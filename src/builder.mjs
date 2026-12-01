import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
    HOSTS,
    findDiscordResources,
    findSource,
    hostArtifactPath,
    hostConfigArtifactPath,
    hostConfigDir,
    hostPackageCacheDir,
    hostPatcherTarget,
    hostSourceDir,
    isDiscordRunning,
    readHostMeta,
    sourceVersion
} from "./hosts.mjs";
import { hostCompatibility } from "./manifest.mjs";
import { assertValidPackage, extractPayload, loadPackage } from "./package.mjs";
import { ensureSource } from "./source.mjs";
import { ensurePnpm, pnpmEnv, runPnpm } from "./toolchain.mjs";
import { deployHost } from "./deploy.mjs";
import {
    forgetPackage,
    hostState,
    installedPackages,
    loadConfig,
    loadState,
    recordPackage,
    saveState
} from "./state.mjs";
import {
    ensureDir,
    exists,
    rmrf,
    sha256File,
    stamp
} from "./util.mjs";

function log(onLog, message) {
    onLog?.(message);
}

function pluginDir(sourceDir, pluginName) {
    return join(sourceDir, "src", "userplugins", pluginName);
}

async function ensureDependencies(pnpm, sourceDir, { force, onLog }) {
    const nodeModules = join(sourceDir, "node_modules");
    if (!force && (await exists(nodeModules))) {
        log(onLog, "Using the source tree's existing node_modules.");
        return;
    }

    log(onLog, "Installing source dependencies (this can take a few minutes)…");
    const env = await pnpmEnv(pnpm, { CI: "1", PNPM_DISABLE_SELF_UPDATE_CHECK: "1" });
    try {
        await runPnpm(pnpm, ["install", "--frozen-lockfile", "--prefer-offline"], {
            cwd: sourceDir,
            timeoutMs: 20 * 60 * 1000,
            env,
            onLine: line => onLog?.(line.text)
        });
    } catch {
        log(onLog, "Frozen-lockfile install failed; retrying with a normal install.");
        await runPnpm(pnpm, ["install", "--prefer-offline"], {
            cwd: sourceDir,
            timeoutMs: 20 * 60 * 1000,
            env,
            onLine: line => onLog?.(line.text)
        });
    }
}

async function missingScriptStep(sourceDir, script) {
    try {
        const pkg = JSON.parse(await readFile(join(sourceDir, "package.json"), "utf8"));
        const command = pkg.scripts?.[script];
        if (!command) return null;
        const defined = new Set(Object.keys(pkg.scripts));
        for (const match of command.matchAll(/\bpnpm(?: run)? ([a-zA-Z0-9:_-]+)/g)) {
            const name = match[1];
            if (["install", "add", "remove", "exec", "dlx", "why", "update"].includes(name)) continue;
            if (!defined.has(name)) return name;
        }
    } catch {
        // no package.json or scripts
    }
    return null;
}

async function runBuildFallback(hostId, pnpm, sourceDir, onLine) {
    const fallback = HOSTS[hostId].buildFallback;
    if (!fallback) return false;
    const args = fallback.args ?? [];
    await runPnpm(pnpm, ["exec", process.execPath, ...args], {
        cwd: sourceDir,
        timeoutMs: 45 * 60 * 1000,
        env: await pnpmEnv(pnpm, {
            CI: "1",
            NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=4096",
            PNPM_DISABLE_SELF_UPDATE_CHECK: "1"
        }),
        onLine
    });
    return true;
}

async function buildSource(hostId, pnpm, sourceDir, onLog) {
    const script = HOSTS[hostId].buildScript;
    const missing = await missingScriptStep(sourceDir, script);
    if (missing && HOSTS[hostId].buildFallback) {
        log(
            onLog,
            `${HOSTS[hostId].label}'s "${script}" script calls missing script "${missing}"; ` +
            "running the build step directly."
        );
        await runBuildFallback(hostId, pnpm, sourceDir, line => onLog?.(line.text));
        return;
    }

    log(onLog, `Building ${HOSTS[hostId].label} with \`pnpm ${script}\`…`);
    const env = await pnpmEnv(pnpm, {
        CI: "1",
        NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=4096",
        PNPM_DISABLE_SELF_UPDATE_CHECK: "1"
    });
    try {
        await runPnpm(pnpm, ["run", script], {
            cwd: sourceDir,
            timeoutMs: 45 * 60 * 1000,
            env,
            onLine: line => onLog?.(line.text)
        });
    } catch (error) {
        if (!HOSTS[hostId].buildFallback || !/not found|ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL/.test(String(error?.message))) {
            throw error;
        }
        log(onLog, `\`pnpm ${script}\` failed; retrying the build step directly.`);
        await runBuildFallback(hostId, pnpm, sourceDir, line => onLog?.(line.text));
    }
}

async function resolveSourceForPlan(hostId, options, config) {
    const explicit = options.sourceDir ?? config.sources?.[hostId] ?? null;
    if (explicit) return explicit;
    return (await findSource(hostId)) ?? hostSourceDir(hostId);
}

export async function planInstall(pkg, options = {}) {
    const hostId = options.hostId;
    if (!HOSTS[hostId]) throw new Error(`Unknown host: ${hostId}`);
    const config = options.config ?? (await loadConfig());
    const sourceDir = await resolveSourceForPlan(hostId, options, config);
    const target = pluginDir(sourceDir, pkg.manifest.pluginName);
    const artifact = hostArtifactPath(hostId, sourceDir);
    const compatibility = hostCompatibility(pkg.manifest, hostId, await sourceVersion(sourceDir));
    return {
        hostId,
        hostLabel: HOSTS[hostId].label,
        sourceDir,
        pluginName: pkg.manifest.pluginName,
        pluginDir: target,
        artifact,
        configArtifact: hostConfigArtifactPath(hostId),
        patcher: hostPatcherTarget(hostId),
        deploy: HOSTS[hostId].deploy,
        configDir: hostConfigDir(hostId),
        discord: await findDiscordResources().catch(() => null),
        compatibility,
        packageId: pkg.manifest.id,
        version: pkg.manifest.version
    };
}

/**
 * Install a validated package into one mod.
 * The package is copied into the mod's source tree, the mod is rebuilt, the
 * build is placed in the mod's normal config directory, and Discord's
 * app.asar is pointed at it.
 */
export async function installPackage(pkg, options = {}) {
    if (!HOSTS[options.hostId]) throw new Error(`Unknown host: ${options.hostId}`);
    assertValidPackage(pkg);

    const { onLog, hostId } = options;
    const manifest = pkg.manifest;

    if (!manifest.integrity && !options.allowUnverified) {
        throw new Error("Package has no integrity map; use --allow-unverified to install it anyway");
    }
    if ((pkg.summary.hasNative || manifest.native) && !options.allowNative) {
        throw new Error("Package contains native code; pass --allow-native after reviewing it");
    }
    if (options.dryRun) {
        return { plan: await planInstall(pkg, options), dryRun: true, deployed: false };
    }

    const state = options.state ?? (await loadState());
    const config = options.config ?? (await loadConfig());
    const sourceDirOption = options.sourceDir ?? config.sources?.[hostId] ?? null;
    const meta = hostId === "testcord" ? await readHostMeta(hostId) : null;
    const commit = hostId === "testcord" ? meta?.data?.hash ?? null : null;

    const source = await ensureSource(hostId, {
        explicit: sourceDirOption,
        commit,
        onLog
    });
    for (const warning of source.warnings) log(onLog, `Warning: ${warning}`);

    const compatibility = hostCompatibility(
        manifest,
        hostId,
        source.version ?? (await sourceVersion(source.dir))
    );
    if (!compatibility.supported && !options.force) {
        throw new Error(`Package is not compatible: ${compatibility.reason}`);
    }
    if (!compatibility.supported) {
        log(onLog, `Warning: ${compatibility.reason} (continuing because --force was used)`);
    }
    if (manifest.compatibility && !manifest.compatibility[hostId]) {
        log(onLog, `Warning: package does not list ${HOSTS[hostId].label} in its compatibility map.`);
    }

    const willDeploy = !options.buildOnly && !options.skipBuild;
    if (willDeploy) {
        const running = await isDiscordRunning();
        if (running.running) {
            if (!options.force) {
                throw new Error(`Discord is running (${running.names.join(", ")}). Close it before installing.`);
            }
            log(onLog, `Warning: Discord is running (${running.names.join(", ")}); patching may fail.`);
        }
    }

    const target = pluginDir(source.dir, manifest.pluginName);
    const collision = installedPackages(state, hostId).find(
        entry => entry.pluginName === manifest.pluginName && entry.id !== manifest.id
    );
    if (collision) {
        throw new Error(
            `Another installed package (${collision.id}) already uses the plugin folder ${manifest.pluginName}`
        );
    }

    const pnpm = options.skipBuild ? null : await ensurePnpm({ hostId, sourceDir: source.dir, onLog });

    const parent = dirname(target);
    await ensureDir(parent);
    const suffix = `${stamp()}-${process.pid}`;
    const temp = join(parent, `.${manifest.pluginName}.dcplugin-tmp-${suffix}`);
    const backup = join(parent, `.${manifest.pluginName}.dcplugin-bak-${suffix}`);
    let movedOld = false;
    let installedNew = false;

    const restore = async () => {
        await rmrf(temp);
        if (installedNew) {
            await rmrf(target);
            installedNew = false;
        }
        if (movedOld && (await exists(backup))) {
            await rename(backup, target);
            movedOld = false;
        }
    };

    try {
        await extractPayload(pkg, temp);
        if (await exists(target)) {
            await rename(target, backup);
            movedOld = true;
        }
        await rename(temp, target);
        installedNew = true;
        log(onLog, `Copied ${manifest.pluginName} into ${target}`);

        if (options.skipBuild) {
            log(onLog, "Skipped the build. The plugin is only present in the source tree.");
            if (movedOld) {
                await rmrf(backup);
                movedOld = false;
            }
            return { plan: await planInstall(pkg, options), deployed: false, skippedBuild: true, source: source.dir };
        }

        await ensureDependencies(pnpm, source.dir, {
            force: Boolean(source.changed || source.cloned || source.downloaded),
            onLog
        });
        await buildSource(hostId, pnpm, source.dir, onLog);

        if (options.buildOnly) {
            log(onLog, "Build finished; skipping deployment because --build-only was used.");
            if (movedOld) {
                await rmrf(backup);
                movedOld = false;
            }
            return {
                plan: await planInstall(pkg, options),
                deployed: false,
                buildOnly: true,
                source: source.dir
            };
        }

        const deployment = await deployHost({ hostId, sourceDir: source.dir, onLog });

        const cacheDir = hostPackageCacheDir();
        await ensureDir(cacheDir);
        const cachePath = join(cacheDir, `${manifest.id}-${manifest.version}.dcplugin`);
        const archivePath = options.archivePath ? resolve(options.archivePath) : null;
        if (options.archiveBuffer) {
            await writeFile(cachePath, options.archiveBuffer);
        } else if (archivePath && archivePath !== resolve(cachePath)) {
            await copyFile(archivePath, cachePath);
        } else if (pkg.path && resolve(pkg.path) !== resolve(cachePath)) {
            await copyFile(pkg.path, cachePath);
        } else if (!(await exists(cachePath))) {
            throw new Error("Cannot cache the installed package: no archive path or buffer was provided");
        }
        const sha256 = await sha256File(cachePath);

        const now = new Date().toISOString();
        const recorded = recordPackage(state, hostId, pkg, {
            source: source.dir,
            archive: cachePath,
            sha256,
            deploy: HOSTS[hostId].deploy,
            lastBuildAt: now,
            lastDeployAt: now
        });
        hostState(state, hostId).lastBuildAt = now;
        hostState(state, hostId).lastDeployAt = now;
        await saveState(state);

        if (movedOld) {
            await rmrf(backup);
            movedOld = false;
        }

        return {
            plan: await planInstall(pkg, options),
            deployed: true,
            source: source.dir,
            deployment,
            record: recorded,
            sha256,
            size: pkg.archiveSize
        };
    } catch (error) {
        await restore();
        throw error;
    }
}

export async function removePackage(options = {}) {
    const hostId = options.hostId;
    if (!HOSTS[hostId]) throw new Error(`Unknown host: ${hostId}`);
    const state = options.state ?? (await loadState());
    const host = hostState(state, hostId);
    const existing = host.packages[options.id];
    if (!existing) throw new Error(`No package with id ${options.id} is installed in ${HOSTS[hostId].label}`);
    if (options.dryRun) {
        return { plan: { hostId, id: options.id, pluginName: existing.pluginName }, dryRun: true };
    }

    const config = options.config ?? (await loadConfig());
    const sourceDirOption = options.sourceDir ?? host.source ?? config.sources?.[hostId] ?? null;
    const meta = hostId === "testcord" ? await readHostMeta(hostId) : null;
    const source = await ensureSource(hostId, {
        explicit: sourceDirOption,
        commit: meta?.data?.hash ?? null,
        onLog: options.onLog
    });

    if (!options.buildOnly && !options.skipBuild) {
        const running = await isDiscordRunning();
        if (running.running) {
            if (!options.force) {
                throw new Error(`Discord is running (${running.names.join(", ")}). Close it before removing.`);
            }
            options.onLog?.(`Warning: Discord is running (${running.names.join(", ")}); patching may fail.`);
        }
    }

    const target = pluginDir(source.dir, existing.pluginName);
    const backup = join(dirname(target), `.${existing.pluginName}.dcplugin-remove-${stamp()}`);
    let moved = false;
    if (await exists(target)) {
        await rename(target, backup);
        moved = true;
    }

    try {
        if (!options.skipBuild) {
            const pnpm = await ensurePnpm({ hostId, sourceDir: source.dir, onLog: options.onLog });
            await ensureDependencies(pnpm, source.dir, { force: false, onLog: options.onLog });
            await buildSource(hostId, pnpm, source.dir, options.onLog);
            if (!options.buildOnly) {
                await deployHost({ hostId, sourceDir: source.dir, onLog: options.onLog });
            }
        }
        if (!options.buildOnly && !options.skipBuild) {
            forgetPackage(state, hostId, options.id);
            host.lastDeployAt = new Date().toISOString();
            await saveState(state);
        }
        if (moved) await rmrf(backup);
        return { removed: options.id, pluginName: existing.pluginName, deployed: !options.buildOnly && !options.skipBuild };
    } catch (error) {
        if (moved && (await exists(backup))) {
            await rename(backup, target).catch(() => {});
        }
        throw error;
    }
}

export async function repairHost(options = {}) {
    const hostId = options.hostId;
    if (!HOSTS[hostId]) throw new Error(`Unknown host: ${hostId}`);
    const state = options.state ?? (await loadState());
    const host = hostState(state, hostId);
    const packages = installedPackages(state, hostId);
    if (packages.length === 0) {
        throw new Error(`No packages are recorded for ${HOSTS[hostId].label}`);
    }

    const config = options.config ?? (await loadConfig());
    const sourceDirOption = options.sourceDir ?? host.source ?? config.sources?.[hostId] ?? null;
    const meta = hostId === "testcord" ? await readHostMeta(hostId) : null;
    const source = await ensureSource(hostId, {
        explicit: sourceDirOption,
        commit: meta?.data?.hash ?? null,
        onLog: options.onLog
    });

    if (!options.buildOnly) {
        const running = await isDiscordRunning();
        if (running.running && !options.force) {
            throw new Error(`Discord is running (${running.names.join(", ")}). Close it before repairing.`);
        }
    }

    for (const entry of packages) {
        const target = pluginDir(source.dir, entry.pluginName);
        if (await exists(target)) continue;
        if (!entry.archive || !(await exists(entry.archive))) {
            options.onLog?.(`Warning: ${entry.pluginName} is missing from the source and its archive is gone.`);
            continue;
        }
        const pkg = await loadPackage(entry.archive);
        assertValidPackage(pkg);
        await extractPayload(pkg, target);
        options.onLog?.(`Restored ${entry.pluginName} from ${entry.archive}`);
    }

    const pnpm = await ensurePnpm({ hostId, sourceDir: source.dir, onLog: options.onLog });
    await ensureDependencies(pnpm, source.dir, {
        force: Boolean(source.changed || source.cloned || source.downloaded),
        onLog: options.onLog
    });
    await buildSource(hostId, pnpm, source.dir, options.onLog);
    if (!options.buildOnly) {
        await deployHost({ hostId, sourceDir: source.dir, onLog: options.onLog });
        const now = new Date().toISOString();
        host.lastBuildAt = now;
        host.lastDeployAt = now;
        host.source = source.dir;
        await saveState(state);
    }

    return {
        hostId,
        source: source.dir,
        packages: packages.map(pkg => pkg.id),
        deployed: !options.buildOnly
    };
}

export async function installFromFile(path, options = {}) {
    const pkg = await loadPackage(path, { requireIntegrity: !options.allowUnverified });
    return installPackage(pkg, { ...options, archivePath: path });
}
