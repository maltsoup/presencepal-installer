import { join } from "node:path";
import { dcpluginConfigDir, hostConfigDir } from "./hosts.mjs";
import { readJson, writeJson } from "./util.mjs";

export const STATE_VERSION = 1;

export function statePath() {
    return join(dcpluginConfigDir(), "state.json");
}

export function configPath() {
    return join(dcpluginConfigDir(), "config.json");
}

export function defaultState() {
    return { version: STATE_VERSION, hosts: {} };
}

export async function loadState() {
    const state = await readJson(statePath()).catch(() => null);
    if (!state || typeof state !== "object" || Array.isArray(state)) return defaultState();
    if (!state.hosts || typeof state.hosts !== "object") state.hosts = {};
    if (state.version !== STATE_VERSION) state.version = STATE_VERSION;
    return state;
}

export async function saveState(state) {
    await writeJson(statePath(), state);
}

export async function loadConfig() {
    const config = await readJson(configPath()).catch(() => null);
    if (!config || typeof config !== "object" || Array.isArray(config)) {
        return { sources: {}, lastHost: null };
    }
    if (!config.sources || typeof config.sources !== "object") config.sources = {};
    return config;
}

export async function saveConfig(config) {
    await writeJson(configPath(), config);
}

export function hostState(state, hostId) {
    if (!state.hosts[hostId]) {
        state.hosts[hostId] = {
            source: null,
            lastBuildAt: null,
            lastDeployAt: null,
            packages: {}
        };
    }
    if (!state.hosts[hostId].packages || typeof state.hosts[hostId].packages !== "object") {
        state.hosts[hostId].packages = {};
    }
    return state.hosts[hostId];
}

export function installedPackages(state, hostId) {
    return Object.values(hostState(state, hostId).packages);
}

export function findPackageById(state, id) {
    for (const [hostId, host] of Object.entries(state.hosts)) {
        if (host.packages?.[id]) return { hostId, package: host.packages[id] };
    }
    return null;
}

export function findPackageByPluginName(state, hostId, pluginName) {
    for (const pkg of installedPackages(state, hostId)) {
        if (pkg.pluginName === pluginName) return pkg;
    }
    return null;
}

export function recordPackage(state, hostId, pkg, details) {
    const host = hostState(state, hostId);
    host.source = details.source ?? host.source;
    host.lastBuildAt = details.lastBuildAt ?? host.lastBuildAt;
    host.lastDeployAt = details.lastDeployAt ?? host.lastDeployAt;
    host.packages[pkg.manifest.id] = {
        id: pkg.manifest.id,
        name: pkg.manifest.name,
        pluginName: pkg.manifest.pluginName,
        version: pkg.manifest.version,
        archive: details.archive,
        sha256: details.sha256,
        installedAt: new Date().toISOString(),
        source: details.source ?? host.source,
        deploy: details.deploy,
        configDir: hostConfigDir(hostId)
    };
    return host.packages[pkg.manifest.id];
}

export function forgetPackage(state, hostId, id) {
    const host = hostState(state, hostId);
    const existing = host.packages[id];
    delete host.packages[id];
    return existing;
}

export function clearHost(state, hostId) {
    state.hosts[hostId] = {
        source: null,
        lastBuildAt: null,
        lastDeployAt: null,
        packages: {}
    };
}
