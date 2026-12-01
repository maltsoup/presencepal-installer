import { execFile } from "node:child_process";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { exists, readJson } from "./util.mjs";

const execFileAsync = promisify(execFile);

export const HOSTS = {
    vencord: {
        id: "vencord",
        label: "Vencord",
        configDirName: "Vencord",
        repo: "https://github.com/Vendicated/Vencord",
        repoKind: "github",
        buildScript: "build",
        deploy: "dist",
        artifact: "dist",
        configArtifact: "dist",
        patcherFile: "dist/patcher.js"
    },
    equicord: {
        id: "equicord",
        label: "Equicord",
        configDirName: "Equicord",
        repo: "https://github.com/Equicord/Equicord",
        repoKind: "github",
        buildScript: "build",
        deploy: "asar",
        artifact: "dist/desktop.asar",
        configArtifact: "equicord.asar",
        asarName: "equicord.asar",
        patcherFile: "equicord.asar"
    },
    testcord: {
        id: "testcord",
        label: "TestCord",
        configDirName: "TestCord",
        repo: "https://git.testcord.dev/testcord.git",
        repoKind: "gitlab",
        buildScript: "buildStandalone",
        deploy: "asar",
        artifact: "dist/desktop.asar",
        configArtifact: "testcord.asar",
        asarName: "testcord.asar",
        metadataName: "testcord.asar.installer.json",
        patcherFile: "testcord.asar"
    },
    mallcord: {
        id: "mallcord",
        label: "MallCord",
        configDirName: "MallCord",
        repo: "https://github.com/MallCord/MallCord",
        repoKind: "github",
        buildScript: "build",
        // MallCord's package script calls `pnpm depCheck`, but the repository
        // does not define that script. Run the actual build step directly.
        buildFallback: {
            args: [
                "--require=./scripts/suppressExperimentalWarnings.js",
                "scripts/build/build.mjs"
            ]
        },
        deploy: "dist",
        artifact: "dist/desktop",
        configArtifact: "dist/desktop",
        patcherFile: "dist/desktop/patcher.js",
        // MallCord's official installer and uninstaller use a directory stub.
        stub: "directory"
    }
};

export const HOST_IDS = Object.keys(HOSTS);

export function isWindows() {
    return process.platform === "win32";
}

export function isMac() {
    return process.platform === "darwin";
}

export function configRoot() {
    if (isWindows()) return process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    if (isMac()) return join(homedir(), "Library", "Application Support");
    return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function dataRoot() {
    if (isWindows()) return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    if (isMac()) return join(homedir(), "Library", "Application Support");
    return process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
}

export function dcpluginConfigDir() {
    return join(configRoot(), "dcplugin");
}

export function dcpluginDataDir() {
    return join(dataRoot(), "dcplugin");
}

export function hostConfigDir(hostId) {
    return join(configRoot(), HOSTS[hostId].configDirName);
}

export function hostSourceDir(hostId) {
    return join(dcpluginDataDir(), "sources", hostId);
}

export function hostPackageCacheDir() {
    return join(dcpluginDataDir(), "packages");
}

/** Built artifact inside a mod's source tree. */
export function hostArtifactPath(hostId, sourceDir) {
    return join(sourceDir, HOSTS[hostId].artifact);
}

/** Where the built artifact lives inside the mod's normal config directory. */
export function hostConfigArtifactPath(hostId) {
    return join(hostConfigDir(hostId), HOSTS[hostId].configArtifact);
}

/** The file Discord's app.asar stub must require. */
export function hostPatcherTarget(hostId) {
    return join(hostConfigDir(hostId), HOSTS[hostId].patcherFile);
}

export async function readPackageJson(dir) {
    try {
        return await readJson(join(dir, "package.json"));
    } catch {
        return null;
    }
}

export async function looksLikeSource(dir, hostId) {
    if (!dir) return false;
    const pkg = await readPackageJson(dir);
    if (!pkg?.scripts?.build) return false;
    if (!(await exists(join(dir, "src")))) return false;
    const expected = HOSTS[hostId];
    if (!expected) return true;
    // TestCord's package name is "testcord"; the others match their labels.
    const expectedName = hostId === "testcord" ? "testcord" : hostId;
    if (pkg.name && pkg.name !== expectedName) {
        // A fork may rename itself, so this is only a soft check.
        return true;
    }
    return true;
}

export async function sourceCandidates(hostId, extra = []) {
    const envName = `DCPLUGIN_SOURCE_${hostId.toUpperCase().replace(/-/g, "_")}`;
    const candidates = [
        process.env[envName],
        ...extra,
        join(homedir(), HOSTS[hostId].label),
        join(homedir(), HOSTS[hostId].label.toLowerCase()),
        join(homedir(), ".cache", `${hostId}-src`),
        join(homedir(), ".cache", hostId),
        join(dataRoot(), hostId),
        join(dataRoot(), hostId, "source"),
        join(dcpluginDataDir(), "sources", hostId),
        hostId === "testcord" ? "/tmp/testcord-src" : null
    ].filter(Boolean);

    const seen = new Set();
    const result = [];
    for (const candidate of candidates) {
        const resolved = candidate;
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        if (await looksLikeSource(resolved, hostId)) {
            result.push(resolved);
        }
    }
    return result;
}

export async function findSource(hostId, extra = []) {
    const candidates = await sourceCandidates(hostId, extra);
    return candidates[0] ?? null;
}

export async function findPnpmCached(hostId) {
    if (hostId !== "testcord") return null;
    const base = join(hostConfigDir(hostId), "installer-source-cache", "tools");
    try {
        const entries = await readdir(base, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || !entry.name.startsWith("pnpm-")) continue;
            const dir = join(base, entry.name);
            for (const candidate of [
                join(dir, "bin", "pnpm"),
                join(dir, "bin", "pnpm.cjs"),
                join(dir, "pnpm"),
                join(dir, "pnpm.cjs")
            ]) {
                if (await exists(candidate)) return candidate;
            }
        }
    } catch {
        // no cache
    }
    return null;
}

export async function findTestcordMetadata() {
    const path = join(hostConfigDir("testcord"), HOSTS.testcord.metadataName);
    try {
        return { path, data: await readJson(path) };
    } catch {
        return null;
    }
}

export async function hostVersion(hostId, sourceDir) {
    if (sourceDir) {
        const pkg = await readPackageJson(sourceDir);
        if (pkg?.version) return pkg.version;
    }
    return null;
}

export function discordBranchFor(name) {
    const lower = String(name).toLowerCase();
    if (lower.includes("development")) return "development";
    if (lower.includes("canary")) return "canary";
    if (lower.includes("ptb")) return "ptb";
    return "stable";
}

function flatpakIdFor(path) {
    const normalized = String(path).replace(/\\/g, "/");
    const match = /(?:^|\/)(?:flatpak\/)?app\/(com\.discordapp\.[^/]+)/.exec(normalized);
    return match?.[1] ?? null;
}

function isUserFlatpak(path) {
    return String(path).replace(/\\/g, "/").includes("/.local/share/flatpak/");
}

async function addResources(out, seen, basePath, resourcesPath, branch, flatpakAppId = null) {
    const appAsar = join(resourcesPath, "app.asar");
    if (!(await exists(appAsar))) return;
    const key = resourcesPath;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
        basePath,
        resourcesPath,
        appAsar,
        branch,
        flatpakAppId,
        isFlatpak: Boolean(flatpakAppId),
        isUserFlatpak: flatpakAppId ? isUserFlatpak(basePath) : false,
        patched: await exists(join(resourcesPath, "_app.asar"))
    });
}

async function scanVersionedBase(out, seen, basePath, branch) {
    await addResources(out, seen, basePath, join(basePath, "resources"), branch, flatpakIdFor(basePath));
    let entries;
    try {
        entries = await readdir(basePath, { withFileTypes: true });
    } catch {
        return;
    }
    const versions = entries
        .filter(entry => entry.isDirectory() && entry.name.startsWith("app-"))
        .map(entry => entry.name)
        .sort()
        .reverse();
    for (const name of versions) {
        await addResources(out, seen, basePath, join(basePath, name, "resources"), branch, flatpakIdFor(basePath));
    }
}

async function scanFlatpakRoot(out, seen, root) {
    let apps;
    try {
        apps = await readdir(root, { withFileTypes: true });
    } catch {
        return;
    }
    for (const app of apps) {
        if (!app.isDirectory() || !app.name.startsWith("com.discordapp.")) continue;
        const appDir = join(root, app.name);
        const filesDir = join(appDir, "current", "active", "files");
        await addResources(out, seen, appDir, join(filesDir, "resources"), discordBranchFor(app.name), app.name);
        let entries;
        try {
            entries = await readdir(filesDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            await addResources(
                out,
                seen,
                appDir,
                join(filesDir, entry.name, "resources"),
                discordBranchFor(entry.name),
                app.name
            );
        }
    }
}

/**
 * Find every Discord installation, including flatpak builds.
 * @returns {Promise<Array<{basePath: string, resourcesPath: string, appAsar: string, branch: string, flatpakAppId: string|null, isFlatpak: boolean, isUserFlatpak: boolean, patched: boolean}>>}
 */
export async function listDiscordResources() {
    const out = [];
    const seen = new Set();
    const home = homedir();

    if (isWindows()) {
        const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
        for (const name of ["Discord", "DiscordCanary", "DiscordPTB", "DiscordDevelopment"]) {
            await scanVersionedBase(out, seen, join(local, name), discordBranchFor(name));
        }
    } else if (isMac()) {
        for (const name of ["Discord", "Discord Canary", "Discord PTB", "Discord Development"]) {
            for (const base of [`/Applications/${name}.app`, join(home, "Applications", `${name}.app`)]) {
                await addResources(out, seen, base, join(base, "Contents", "Resources"), discordBranchFor(name));
            }
        }
    } else {
        const configHome = process.env.XDG_CONFIG_HOME || join(home, ".config");
        const bases = [
            [join(configHome, "discord"), "stable"],
            [join(configHome, "discordcanary"), "canary"],
            [join(configHome, "discordptb"), "ptb"],
            [join(configHome, "discorddevelopment"), "development"],
            ["/opt/discord", "stable"],
            ["/opt/Discord", "stable"],
            ["/usr/share/discord", "stable"],
            ["/usr/share/Discord", "stable"],
            ["/usr/lib/discord", "stable"],
            ["/usr/lib/Discord", "stable"],
            ["/usr/lib64/discord", "stable"],
            ["/usr/lib64/Discord", "stable"],
            [join(home, ".local", "share", "discord"), "stable"]
        ];
        for (const [base, branch] of bases) {
            await scanVersionedBase(out, seen, base, branch);
        }
        await scanFlatpakRoot(out, seen, join(home, ".local", "share", "flatpak", "app"));
        await scanFlatpakRoot(out, seen, "/var/lib/flatpak/app");
    }

    const rank = { stable: 0, canary: 1, ptb: 2, development: 3 };
    out.sort((a, b) => {
        if (a.patched !== b.patched) return a.patched ? -1 : 1;
        const branch = (rank[a.branch] ?? 9) - (rank[b.branch] ?? 9);
        if (branch !== 0) return branch;
        return b.resourcesPath.localeCompare(a.resourcesPath, undefined, { numeric: true });
    });
    return out;
}

export async function findDiscordResources() {
    return (await listDiscordResources())[0] ?? null;
}

export async function findDiscordAsar() {
    return (await findDiscordResources())?.appAsar ?? null;
}

export async function isDiscordRunning() {
    const names = ["Discord", "DiscordCanary", "DiscordPTB", "DiscordDevelopment"];
    if (isWindows()) {
        try {
            const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"]);
            const found = names.filter(name => stdout.toLowerCase().includes(`${name.toLowerCase()}.exe`));
            return { running: found.length > 0, names: found };
        } catch {
            return { running: false, names: [] };
        }
    }
    const found = [];
    for (const name of names) {
        for (const candidate of [name, name.toLowerCase()]) {
            try {
                await execFileAsync("pgrep", ["-x", candidate]);
                if (!found.includes(name)) found.push(name);
                break;
            } catch {
                // try the next spelling
            }
        }
    }
    return { running: found.length > 0, names: found };
}

export async function deployKind(hostId) {
    return HOSTS[hostId].deploy;
}

/**
 * Detect every supported mod on this machine.
 * `extraSources` can pin a source directory per host.
 */
export async function detectHosts(extraSources = {}) {
    const results = [];
    const discordInstall = await findDiscordResources();
    for (const host of Object.values(HOSTS)) {
        const configDir = hostConfigDir(host.id);
        const source = await findSource(host.id, extraSources[host.id] ? [extraSources[host.id]] : []);
        const hasConfig = await exists(configDir);
        const hasAsar = host.asarName ? await exists(join(configDir, host.asarName)) : false;
        const hasPatcher = await exists(hostPatcherTarget(host.id));
        const meta = host.id === "testcord" ? await findTestcordMetadata() : null;
        const installed = hasConfig || hasAsar || Boolean(source);
        results.push({
            id: host.id,
            label: host.label,
            installed,
            hasConfig,
            hasAsar,
            hasPatcher,
            configDir,
            source,
            version: await hostVersion(host.id, source),
            repo: host.repo,
            deploy: await deployKind(host.id),
            patcher: hostPatcherTarget(host.id),
            commit: meta?.data?.hash ?? null,
            cachedAsar: meta?.data?.sha256 ?? null,
            discord: discordInstall
        });
    }
    return results;
}

export function hostBuildCommand(hostId) {
    return HOSTS[hostId].buildScript;
}

export function hostRepo(hostId) {
    return HOSTS[hostId].repo;
}

export function hostLabel(hostId) {
    return HOSTS[hostId]?.label ?? hostId;
}

export async function sourceVersion(sourceDir) {
    const pkg = await readPackageJson(sourceDir);
    return pkg?.version ?? null;
}

export async function sourceManager(sourceDir) {
    const pkg = await readPackageJson(sourceDir);
    return pkg?.packageManager ?? null;
}

export async function sourceLockfile(sourceDir) {
    for (const name of ["pnpm-lock.yaml", "pnpm-lock.yml"]) {
        if (await exists(join(sourceDir, name))) return name;
    }
    return null;
}

export async function isDirectory(path) {
    try {
        return (await stat(path)).isDirectory();
    } catch {
        return false;
    }
}

export function displayPath(path) {
    if (!path) return "";
    const home = homedir();
    return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

export function asarBaseName(hostId) {
    const host = HOSTS[hostId];
    return host.asarName ?? basename(join(hostConfigDir(hostId), "dist"));
}

export function hostDistDir(sourceDir) {
    return join(sourceDir, "dist");
}

export function hostAsarPath(hostId) {
    const host = HOSTS[hostId];
    return join(hostConfigDir(hostId), host.asarName ?? "desktop.asar");
}

export function hostMetadataPath(hostId) {
    const host = HOSTS[hostId];
    return join(hostConfigDir(hostId), host.metadataName ?? "installer.json");
}

export async function readHostMeta(hostId) {
    const path = hostMetadataPath(hostId);
    try {
        return { path, data: JSON.parse(await readFile(path, "utf8")) };
    } catch {
        return null;
    }
}

export function relativeToHome(path) {
    if (!path) return "";
    const home = homedir();
    return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

export function sourceDisplayName(path) {
    return path ? basename(dirname(path)) + "/" + basename(path) : "";
}

export const __internal = {
    addResources,
    scanVersionedBase,
    scanFlatpakRoot,
    execFileAsync
};
