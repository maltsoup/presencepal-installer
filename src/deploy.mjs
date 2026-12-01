import { copyFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
    HOSTS,
    findDiscordResources,
    hostArtifactPath,
    hostConfigArtifactPath,
    hostConfigDir,
    hostPatcherTarget,
    listDiscordResources
} from "./hosts.mjs";
import { run } from "./toolchain.mjs";
import { asarRequiresTarget, createAsarStub } from "./asar.mjs";
import {
    copyDir,
    ensureDir,
    exists,
    readJson,
    rmrf,
    sha256File,
    stamp,
    writeFileAtomic,
    writeJson
} from "./util.mjs";

const MIN_VANILLA_ASAR = 1024 * 1024;

function log(onLog, message) {
    onLog?.(message);
}

async function artifactLooksComplete(hostId, artifact) {
    if (!(await exists(artifact))) return false;
    if (hostId === "vencord" || hostId === "mallcord") {
        return exists(join(artifact, "patcher.js"));
    }
    return true;
}

function copyFilter(entry) {
    return entry.name !== "Installer" && entry.name !== ".DS_Store" && entry.name !== "Thumbs.db";
}

async function replaceArtifact(hostId, sourceDir, { onLog } = {}) {
    const source = hostArtifactPath(hostId, sourceDir);
    if (!(await artifactLooksComplete(hostId, source))) {
        throw new Error(`Build finished but ${source} is missing or incomplete`);
    }

    const target = hostConfigArtifactPath(hostId);
    await ensureDir(dirname(target));
    const suffix = `${stamp()}-${process.pid}`;
    const temp = `${target}.dcplugin-new-${suffix}`;
    const backup = (await exists(target)) ? `${target}.dcplugin-bak-${suffix}` : null;

    try {
        // Stage first so a failed copy never truncates the artifact Discord is
        // currently using. The final swap is two renames.
        const info = await stat(source);
        if (info.isDirectory()) {
            await copyDir(source, temp, copyFilter);
        } else {
            await copyFile(source, temp);
        }
        if (backup) await rename(target, backup);
        await rename(temp, target);
    } catch (error) {
        await rmrf(temp).catch(() => {});
        if (backup && (await exists(backup)) && !(await exists(target))) {
            await rename(backup, target).catch(() => {});
        }
        throw error;
    }

    log(onLog, `Installed the ${HOSTS[hostId].label} build into ${target}`);
    return { target, backup, source };
}

async function pruneArtifactBackups(target, keep = 3) {
    const dir = dirname(target);
    const prefix = `${basename(target)}.dcplugin-bak-`;
    try {
        const { readdir } = await import("node:fs/promises");
        const entries = (await readdir(dir)).filter(name => name.startsWith(prefix)).sort();
        for (const name of entries.slice(0, Math.max(0, entries.length - keep))) {
            await rmrf(join(dir, name));
        }
    } catch {
        // best effort
    }
}

async function appAsarRequires(appAsar, target) {
    const info = await stat(appAsar);
    if (info.isFile()) {
        return asarRequiresTarget(await readFile(appAsar), target);
    }
    if (info.isDirectory()) {
        try {
            const index = await readFile(join(appAsar, "index.js"), "utf8");
            return index.includes(JSON.stringify(target)) || index.includes(target);
        } catch {
            return false;
        }
    }
    return false;
}

async function writeAppAsarStub(appAsar, target, stubKind) {
    if (stubKind !== "directory") {
        await writeFileAtomic(appAsar, createAsarStub(target));
        return;
    }

    const temp = `${appAsar}.dcplugin-new-${stamp()}-${process.pid}`;
    await ensureDir(temp);
    try {
        await writeFile(join(temp, "package.json"), JSON.stringify({ name: "discord", main: "index.js" }));
        await writeFile(join(temp, "index.js"), `require(${JSON.stringify(target)});\n`);
        await rename(temp, appAsar);
    } catch (error) {
        await rmrf(temp).catch(() => {});
        throw error;
    }
}

async function patchAppAsar(target, { onLog, install, stubKind = "file" } = {}) {
    if (!install) {
        const installs = await listDiscordResources();
        if (installs.length === 0) {
            throw new Error(
                "Discord could not be found. Install Discord first, or pass the path to its resources folder."
            );
        }
        install = installs[0];
        if (installs.length > 1) {
            log(onLog, `Found ${installs.length} Discord installations; patching ${install.resourcesPath}`);
        }
    }

    const appAsar = join(install.resourcesPath, "app.asar");
    const originalAsar = join(install.resourcesPath, "_app.asar");
    const hadBackup = await exists(originalAsar);
    const appExists = await exists(appAsar);

    if (hadBackup && appExists && (await appAsarRequires(appAsar, target))) {
        log(onLog, `Discord already loads ${target}`);
        return { ...install, target, appAsar, patched: false };
    }

    let movedOriginal = false;
    if (!hadBackup) {
        if (!appExists) {
            throw new Error(`Discord's app.asar is missing at ${appAsar}`);
        }
        const info = await stat(appAsar);
        if (info.isDirectory()) {
            throw new Error(
                `Discord looks partially patched (app.asar is a directory and _app.asar is missing at ${install.resourcesPath}). ` +
                "Repair Discord with its official installer first."
            );
        }
        if (info.size < MIN_VANILLA_ASAR) {
            throw new Error(
                `Discord looks partially patched (app.asar is only ${info.size} bytes and _app.asar is missing). ` +
                "Repair Discord with its official installer first."
            );
        }
        await rename(appAsar, originalAsar);
        movedOriginal = true;
        log(onLog, `Backed up Discord's original app.asar to ${originalAsar}`);
    }

    // Keep the previous stub until the new one is fully written. This makes
    // switching between mods reversible even if the write fails.
    const suffix = `${stamp()}-${process.pid}`;
    const previous = (hadBackup && (await exists(appAsar))) ? `${appAsar}.dcplugin-old-${suffix}` : null;
    if (previous) await rename(appAsar, previous);

    try {
        await writeAppAsarStub(appAsar, target, stubKind);
        log(onLog, `Discord now loads ${target}`);
    } catch (error) {
        await rmrf(appAsar).catch(() => {});
        if (previous) await rename(previous, appAsar).catch(() => {});
        if (movedOriginal) {
            await rename(originalAsar, appAsar).catch(() => {});
        }
        throw error;
    }
    if (previous) await rmrf(previous).catch(() => {});

    let flatpak = null;
    if (install.flatpakAppId) {
        const accessPath = dirname(target);
        const args = ["override"];
        if (install.isUserFlatpak) args.push("--user");
        args.push(install.flatpakAppId, `--filesystem=${accessPath}`);
        try {
            await run("flatpak", args, {
                timeoutMs: 60_000,
                onLine: line => {
                    if (line.text.trim()) log(onLog, line.text);
                }
            });
            flatpak = { ok: true, command: `flatpak ${args.join(" ")}` };
            log(onLog, `Granted the Discord flatpak access to ${accessPath}`);
        } catch (error) {
            flatpak = {
                ok: false,
                command: `flatpak ${args.join(" ")}`,
                error: error.message
            };
            log(
                onLog,
                `Warning: could not grant Discord's flatpak access to ${accessPath}. ` +
                `Run this yourself: flatpak ${args.join(" ")}`
            );
        }
    }

    return { ...install, target, appAsar, patched: true, flatpak };
}

async function updateTestcordMetadata(target, { onLog } = {}) {
    const host = HOSTS.testcord;
    const path = join(hostConfigDir("testcord"), host.metadataName);
    const existing = await readJson(path).catch(() => ({}));
    const sha256 = await sha256File(target);
    await writeJson(path, {
        ...existing,
        sha256,
        dcplugin: {
            installedAt: new Date().toISOString(),
            patcher: target
        }
    });
    log(onLog, `Updated ${path}`);
}

/**
 * Copy the freshly built mod into its normal config directory and point
 * Discord's app.asar at it. This keeps the friend's settings and avoids the
 * source-tree dev layout used by `pnpm inject`.
 */
export async function deployHost({ hostId, sourceDir, onLog, discord } = {}) {
    if (!HOSTS[hostId]) throw new Error(`Unknown host: ${hostId}`);

    const install = discord ?? (await findDiscordResources());
    if (!install) {
        throw new Error("Discord could not be found. Install Discord before installing a mod.");
    }

    const artifact = await replaceArtifact(hostId, sourceDir, { onLog });
    try {
        const patched = await patchAppAsar(hostPatcherTarget(hostId), {
            onLog,
            install,
            stubKind: HOSTS[hostId].stub ?? "file"
        });
        if (hostId === "testcord") {
            await updateTestcordMetadata(hostConfigArtifactPath(hostId), { onLog });
        }
        await pruneArtifactBackups(artifact.target);
        return {
            hostId,
            artifact: artifact.target,
            backup: artifact.backup,
            patcher: hostPatcherTarget(hostId),
            discord: {
                resourcesPath: patched.resourcesPath,
                appAsar: patched.appAsar,
                branch: patched.branch,
                flatpak: patched.flatpak
            },
            patched: patched.patched
        };
    } catch (error) {
        if (artifact.backup) {
            await rmrf(artifact.target).catch(() => {});
            await rename(artifact.backup, artifact.target).catch(() => {});
        }
        throw error;
    }
}
