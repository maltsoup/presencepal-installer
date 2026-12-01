import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZip, readZip } from "../src/zip.mjs";
import {
    hostCompatibility,
    summarizePackage,
    validateManifest,
    verifyIntegrity
} from "../src/manifest.mjs";
import { loadPackage, packDirectory } from "../src/package.mjs";
import { asarRequiresTarget, createAsarStub, readAsarHeader } from "../src/asar.mjs";
import { deployHost } from "../src/deploy.mjs";
import { ensureSource } from "../src/source.mjs";
import { ensureGit, run } from "../src/toolchain.mjs";
import {
    assertSafeRelativePath,
    satisfiesVersion,
    sha256
} from "../src/util.mjs";

async function tempDir() {
    return mkdtemp(join(tmpdir(), "dcplugin-test-"));
}

const validManifest = {
    schema: 1,
    id: "test-plugin",
    name: "Test Plugin",
    pluginName: "TestPlugin",
    version: "1.2.3",
    entry: "index.tsx",
    styles: "styles.css",
    compatibility: {
        vencord: ">=1.0.0",
        testcord: ">=2.0.0"
    },
    permissions: ["discord-api", "theme"]
};

test("zip round-trips files and validates CRCs", () => {
    const payload = randomBytes(4096);
    const zip = createZip([
        { name: "plugin.json", data: Buffer.from("{}") },
        { name: "index.tsx", data: Buffer.from("export default 1;") },
        { name: "assets/payload.bin", data: payload }
    ]);
    const archive = readZip(zip);
    assert.equal(archive.files.size, 3);
    assert.deepEqual(archive.files.get("assets/payload.bin"), payload);
    assert.equal(archive.files.get("plugin.json").toString(), "{}");

    const bad = Buffer.from(zip);
    const payloadOffset = bad.indexOf(payload);
    assert(payloadOffset > 0);
    bad[payloadOffset] ^= 0xff;
    assert.throws(() => readZip(bad), /CRC|decompress/i);
});

test("zip writer rejects unsafe names and duplicates", () => {
    assert.throws(() => createZip([{ name: "../evil", data: Buffer.from("x") }]), /unsafe/i);
    assert.throws(() => createZip([{ name: "/abs", data: Buffer.from("x") }]), /absolute/i);
    assert.throws(
        () => createZip([
            { name: "same.txt", data: Buffer.from("a") },
            { name: "SAME.txt", data: Buffer.from("b") }
        ]),
        /Duplicate/i
    );
});

test("unsafe relative paths are rejected", () => {
    assert.equal(assertSafeRelativePath("src/index.tsx"), "src/index.tsx");
    for (const value of ["", "/etc/passwd", "C:/Windows", "a/../b", "a\\b", "a//b", "./a"]) {
        assert.throws(() => assertSafeRelativePath(value), undefined, value);
    }
});

test("manifest validation catches structural mistakes", () => {
    const good = validateManifest(validManifest);
    assert.equal(good.errors.length, 0);

    const cases = [
        [{ ...validManifest, schema: 2 }, /schema/],
        [{ ...validManifest, id: "UPPER" }, /id/],
        [{ ...validManifest, pluginName: "../Escape" }, /pluginName/],
        [{ ...validManifest, version: "banana" }, /version/],
        [{ ...validManifest, entry: "main.ts" }, /entry/],
        [{ ...validManifest, styles: "styles.txt" }, /styles/],
        [{ ...validManifest, styles: "../styles.css" }, /styles|safe|relative/],
        [{ ...validManifest, native: "/tmp/native.ts" }, /native|safe|relative/],
        [{ ...validManifest, compatibility: { vencord: 1 } }, /compatibility|range/]
    ];
    for (const [raw, pattern] of cases) {
        const result = validateManifest(raw);
        assert.ok(result.errors.some(error => pattern.test(error)), JSON.stringify(result.errors));
    }
});

test("semver compatibility helpers behave", () => {
    assert.equal(satisfiesVersion("1.5.0", ">=1.0.0"), true);
    assert.equal(satisfiesVersion("0.9.9", ">=1.0.0"), false);
    assert.equal(satisfiesVersion("2.3.2", "^2.0.0"), true);
    assert.equal(satisfiesVersion("3.0.0", "^2.0.0"), false);
    assert.equal(satisfiesVersion("1.2.9", "~1.2.0"), true);
    assert.equal(satisfiesVersion("1.3.0", "~1.2.0"), false);
    assert.equal(satisfiesVersion("9.9.9", "*"), true);

    const supported = hostCompatibility(validManifest, "vencord", "1.10.0");
    assert.equal(supported.supported, true);
    const tooOld = hostCompatibility(validManifest, "testcord", "1.0.0");
    assert.equal(tooOld.supported, false);
});

test("pack and load a package with integrity checks", async () => {
    const root = await tempDir();
    try {
        await writeFile(join(root, "plugin.json"), JSON.stringify(validManifest, null, 4));
        await writeFile(join(root, "index.tsx"), "export default definePlugin({ name: \"TestPlugin\" });\n");
        await writeFile(join(root, "styles.css"), ".test { color: red; }\n");
        await writeFile(join(root, ".env"), "SECRET=do-not-pack\n");
        await mkdir(join(root, "assets"));
        await writeFile(join(root, "assets", "extra.txt"), "extra\n");

        const output = join(root, "test.dcplugin");
        const packed = await packDirectory(root, output);
        assert.equal(packed.warnings.length, 0);

        const loaded = await loadPackage(output);
        assert.equal(loaded.errors.length, 0);
        assert.equal(loaded.files.has("index.tsx"), true);
        assert.equal(loaded.files.has("styles.css"), true);
        assert.equal(loaded.files.has("assets/extra.txt"), true);
        assert.equal(loaded.files.has(".env"), false);
        assert.equal(loaded.summary.hasIntegrity, true);
        assert.equal(loaded.summary.fileCount, 4);

        const entries = [...loaded.files.entries()].map(([name, data]) => ({ name, data }));
        const indexEntry = entries.find(entry => entry.name === "index.tsx");
        indexEntry.data = Buffer.from("changed after packing\n");
        const tampered = createZip(entries);
        const bad = await loadPackage(tampered);
        assert.ok(bad.errors.some(error => /integrity check failed/.test(error)));

        const withExtra = [...loaded.files.entries()].map(([name, data]) => ({ name, data }));
        withExtra.push({ name: "smuggled.txt", data: Buffer.from("extra") });
        const extra = await loadPackage(createZip(withExtra));
        assert.ok(extra.errors.some(error => /not covered by the integrity map/.test(error)));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("packages without integrity load with a warning", async () => {
    const manifest = { ...validManifest };
    const files = new Map([
        ["plugin.json", Buffer.from(JSON.stringify(manifest))],
        ["index.tsx", Buffer.from("export default definePlugin({});")],
        ["styles.css", Buffer.from("")]
    ]);
    const loaded = await loadPackage(createZip([...files].map(([name, data]) => ({ name, data }))));
    assert.equal(loaded.errors.length, 0);
    assert.ok(loaded.warnings.some(warning => /integrity/i.test(warning)));
    assert.equal(loaded.summary.hasIntegrity, false);

    const integrity = verifyIntegrity(loaded.manifest, files);
    assert.equal(integrity.errors.length, 0);
    assert.ok(integrity.warnings.some(warning => /integrity/i.test(warning)));
});

test("packages with a missing entry are rejected by the loader", async () => {
    const manifest = { ...validManifest };
    const loaded = await loadPackage(createZip([
        { name: "plugin.json", data: Buffer.from(JSON.stringify(manifest)) },
        { name: "styles.css", data: Buffer.from("") }
    ]));
    assert.ok(loaded.errors.some(error => /entry file is missing/.test(error)));
});

test("summary includes the expected metadata", () => {
    const files = new Map([
        ["plugin.json", Buffer.from("{}")],
        ["index.tsx", Buffer.from("x")],
        ["styles.css", Buffer.from("")]
    ]);
    const summary = summarizePackage(validManifest, files, 1234);
    assert.equal(summary.id, "test-plugin");
    assert.equal(summary.entry, "index.tsx");
    assert.equal(summary.styles, "styles.css");
    assert.equal(summary.fileCount, 3);
    assert.equal(summary.archiveSize, 1234);
    assert.equal(summary.hasNative, false);
    assert.equal(summary.hasIntegrity, false);
});

test("deploy copies the artifact, writes an asar stub and rolls back on failure", {
    skip: process.platform !== "linux" ? "uses XDG paths" : false
}, async () => {
    const oldConfig = process.env.XDG_CONFIG_HOME;
    const oldData = process.env.XDG_DATA_HOME;
    const root = await tempDir();
    const configHome = join(root, "config");
    const dataHome = join(root, "data");
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.XDG_DATA_HOME = dataHome;
    try {
        const source = join(root, "source");
        const resources = join(root, "discord", "resources");
        await mkdir(join(source, "dist"), { recursive: true });
        await mkdir(resources, { recursive: true });
        const build = Buffer.from(`built-mod-${"x".repeat(2048)}`);
        await writeFile(join(source, "dist", "desktop.asar"), build);

        const vanilla = Buffer.alloc(1024 * 1024 + 32, 7);
        await writeFile(join(resources, "app.asar"), vanilla);

        const install = {
            basePath: join(root, "discord"),
            resourcesPath: resources,
            appAsar: join(resources, "app.asar"),
            branch: "stable",
            flatpakAppId: null,
            isFlatpak: false,
            isUserFlatpak: false,
            patched: false
        };

        const result = await deployHost({
            hostId: "testcord",
            sourceDir: source,
            discord: install
        });
        const target = join(configHome, "TestCord", "testcord.asar");
        assert.equal(result.artifact, target);
        assert.deepEqual(await readFile(target), build);
        assert.deepEqual(await readFile(join(resources, "_app.asar")), vanilla);

        const stub = await readFile(join(resources, "app.asar"));
        assert.equal(asarRequiresTarget(stub, target), true);
        assert.equal(readAsarHeader(stub) !== null, true);

        const meta = JSON.parse(await readFile(join(configHome, "TestCord", "testcord.asar.installer.json"), "utf8"));
        assert.equal(meta.dcplugin.patcher, target);
        assert.equal(meta.sha256.length, 64);

        const again = await deployHost({
            hostId: "testcord",
            sourceDir: source,
            discord: install
        });
        assert.equal(again.patched, false);

        // A missing Discord app.asar must not leave the new artifact behind.
        const badResources = join(root, "broken", "resources");
        await mkdir(badResources, { recursive: true });
        const oldArtifact = Buffer.from("old build");
        const configArtifact = join(configHome, "TestCord", "testcord.asar");
        await writeFile(configArtifact, oldArtifact);
        await writeFile(join(source, "dist", "desktop.asar"), Buffer.from("new build"));
        await assert.rejects(
            deployHost({
                hostId: "testcord",
                sourceDir: source,
                discord: {
                    ...install,
                    resourcesPath: badResources,
                    appAsar: join(badResources, "app.asar"),
                    patched: false
                }
            }),
            /app\.asar is missing/i
        );
        assert.deepEqual(await readFile(configArtifact), oldArtifact);
    } finally {
        if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = oldConfig;
        if (oldData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = oldData;
        await rm(root, { recursive: true, force: true });
    }
});

test("each host deploy layout matches its mod loader", {
    skip: process.platform !== "linux" ? "uses XDG paths" : false
}, async () => {
    const oldConfig = process.env.XDG_CONFIG_HOME;
    const oldData = process.env.XDG_DATA_HOME;
    const root = await tempDir();
    process.env.XDG_CONFIG_HOME = join(root, "config");
    process.env.XDG_DATA_HOME = join(root, "data");
    try {
        const source = join(root, "source");
        const resources = join(root, "discord", "resources");
        await mkdir(resources, { recursive: true });
        await writeFile(join(resources, "app.asar"), Buffer.alloc(1024 * 1024 + 24, 3));

        const install = {
            basePath: join(root, "discord"),
            resourcesPath: resources,
            appAsar: join(resources, "app.asar"),
            branch: "stable",
            flatpakAppId: null,
            isFlatpak: false,
            isUserFlatpak: false,
            patched: false
        };

        const cases = [
            {
                hostId: "vencord",
                artifact: "dist/patcher.js",
                expected: join(root, "config", "Vencord", "dist"),
                target: join(root, "config", "Vencord", "dist", "patcher.js")
            },
            {
                hostId: "equicord",
                artifact: "dist/desktop.asar",
                expected: join(root, "config", "Equicord", "equicord.asar"),
                target: join(root, "config", "Equicord", "equicord.asar")
            },
            {
                hostId: "testcord",
                artifact: "dist/desktop.asar",
                expected: join(root, "config", "TestCord", "testcord.asar"),
                target: join(root, "config", "TestCord", "testcord.asar")
            },
            {
                hostId: "mallcord",
                artifact: "dist/desktop/patcher.js",
                expected: join(root, "config", "MallCord", "dist", "desktop"),
                target: join(root, "config", "MallCord", "dist", "desktop", "patcher.js")
            }
        ];

        for (const entry of cases) {
            const artifactPath = join(source, entry.artifact);
            await mkdir(join(artifactPath, ".."), { recursive: true });
            await writeFile(artifactPath, `patcher for ${entry.hostId}\n`);
            if (entry.hostId === "vencord" || entry.hostId === "mallcord") {
                const dir = entry.hostId === "vencord" ? join(source, "dist") : join(source, "dist", "desktop");
                await writeFile(join(dir, "renderer.js"), "renderer\n");
                await mkdir(join(dir, "Installer"), { recursive: true });
                await writeFile(join(dir, "Installer", "binary"), "do not copy\n");
            }

            const result = await deployHost({ hostId: entry.hostId, sourceDir: source, discord: install });
            assert.equal(result.artifact, entry.expected, entry.hostId);
            assert.deepEqual(
                await readFile(entry.target),
                Buffer.from(`patcher for ${entry.hostId}\n`),
                entry.hostId
            );
            const appAsar = join(resources, "app.asar");
            const appInfo = await stat(appAsar);
            if (entry.hostId === "mallcord") {
                assert.equal(appInfo.isDirectory(), true);
                const index = await readFile(join(appAsar, "index.js"), "utf8");
                assert.ok(index.includes(JSON.stringify(entry.target)));
                const pkg = JSON.parse(await readFile(join(appAsar, "package.json"), "utf8"));
                assert.equal(pkg.main, "index.js");
            } else {
                assert.equal(appInfo.isFile(), true);
                const stub = await readFile(appAsar);
                assert.equal(asarRequiresTarget(stub, entry.target), true, entry.hostId);
                assert.ok(readAsarHeader(stub), entry.hostId);
            }

            if (entry.hostId === "vencord" || entry.hostId === "mallcord") {
                const configDir = join(root, "config", entry.hostId === "vencord" ? "Vencord" : "MallCord");
                const installerDir = entry.hostId === "vencord"
                    ? join(configDir, "dist", "Installer")
                    : join(configDir, "dist", "desktop", "Installer");
                const copiedInstaller = await existsFile(join(installerDir, "binary"));
                assert.equal(copiedInstaller, false, `${entry.hostId} should skip Installer`);
            }
        }
    } finally {
        if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = oldConfig;
        if (oldData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = oldData;
        await rm(root, { recursive: true, force: true });
    }
});

async function existsFile(path) {
    try {
        await readFile(path);
        return true;
    } catch {
        return false;
    }
}

test("asar stubs embed the patcher path in a valid Pickle header", () => {
    const target = "/home/friend/.config/Vencord/dist/patcher.js";
    const stub = createAsarStub(target);
    const header = readAsarHeader(stub);
    assert.ok(header);
    assert.equal(header.files["index.js"].offset, "0");
    assert.equal(header.files["package.json"].offset, String(header.files["index.js"].size));

    const headerLength = stub.readUInt32LE(4);
    const headerPayloadSize = stub.readUInt32LE(8);
    const jsonLength = stub.readUInt32LE(12);
    assert.equal(headerLength, headerPayloadSize + 4);
    assert.equal(headerPayloadSize, 4 + ((jsonLength + 3) & ~3));
    assert.equal(stub.length, 8 + headerLength + header.files["index.js"].size + header.files["package.json"].size);
    assert.equal(asarRequiresTarget(stub, target), true);
    assert.equal(asarRequiresTarget(stub, "/somewhere/else"), false);

    const dataStart = 8 + headerLength;
    const index = stub.subarray(dataStart, dataStart + header.files["index.js"].size).toString();
    assert.equal(index, `require(${JSON.stringify(target)})`);
    assert.equal(sha256(stub).length, 64);

    // Discord's own stub uses the same layout.
    const discordLike = createAsarStub("/config/.config/TestCord/testcord.asar");
    assert.equal(discordLike.readUInt32LE(0), 4);
    assert.ok(readAsarHeader(discordLike));
});

test("source pinning refuses a different commit when tracked files are dirty", async t => {
    if (!(await ensureGit())) return t.skip("git is not installed");

    const root = await tempDir();
    const source = join(root, "source");
    await mkdir(join(source, "src"), { recursive: true });
    await writeFile(
        join(source, "package.json"),
        JSON.stringify({ name: "testcord", version: "1.0.0", scripts: { build: "true" } })
    );
    const git = (...args) => run("git", args, { cwd: source });
    try {
        await git("init", "-q");
        await git("config", "user.email", "dcplugin@example.invalid");
        await git("config", "user.name", "dcplugin");
        await git("add", ".");
        await git("commit", "-qm", "first");
        const head = (await git("rev-parse", "HEAD")).stdout.trim();

        const clean = await ensureSource("testcord", { explicit: source, commit: head });
        assert.equal(clean.commit, head);
        assert.deepEqual(clean.warnings, []);

        const pkgPath = join(source, "package.json");
        await writeFile(pkgPath, `${await readFile(pkgPath, "utf8")}\n`);
        const other = "0".repeat(40);
        await assert.rejects(
            ensureSource("testcord", { explicit: source, commit: other }),
            /tracked local changes/
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
