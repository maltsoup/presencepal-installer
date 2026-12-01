#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
    HOSTS,
    HOST_IDS,
    detectHosts,
    findDiscordAsar,
    hostConfigDir,
    hostSourceDir,
    isDiscordRunning,
    looksLikeSource,
    readHostMeta
} from "../src/hosts.mjs";
import { loadPackage, packDirectory } from "../src/package.mjs";
import { planInstall, installPackage, removePackage, repairHost } from "../src/builder.mjs";
import { loadConfig, loadState, saveConfig } from "../src/state.mjs";
import { ensureGit, ensureNodeVersion, npmVersion, which } from "../src/toolchain.mjs";
import { formatBytes, readJson } from "../src/util.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BOOLEAN_FLAGS = new Set([
    "yes",
    "dry-run",
    "build-only",
    "skip-build",
    "allow-native",
    "allow-unverified",
    "force",
    "json",
    "no-open",
    "help",
    "verbose"
]);

const SHORT_FLAGS = {
    y: "yes",
    o: "output",
    h: "help",
    v: "verbose"
};

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        let arg = argv[i];
        if (arg === "--") {
            positional.push(...argv.slice(i + 1));
            break;
        }
        if (arg.startsWith("--")) {
            let key = arg.slice(2);
            let value;
            const eq = key.indexOf("=");
            if (eq !== -1) {
                value = key.slice(eq + 1);
                key = key.slice(0, eq);
            }
            if (!value && !BOOLEAN_FLAGS.has(key)) {
                const next = argv[i + 1];
                if (next !== undefined && !next.startsWith("-")) {
                    value = next;
                    i++;
                }
            }
            flags[key] = value ?? true;
            continue;
        }
        if (arg.startsWith("-") && arg.length > 1 && !arg.startsWith("--")) {
            const key = SHORT_FLAGS[arg.slice(1)];
            if (!key) throw new Error(`Unknown option: ${arg}`);
            if (!BOOLEAN_FLAGS.has(key)) {
                const next = argv[i + 1];
                if (next !== undefined && !next.startsWith("-")) {
                    flags[key] = next;
                    i++;
                } else {
                    flags[key] = true;
                }
            } else {
                flags[key] = true;
            }
            continue;
        }
        positional.push(arg);
        arg = null;
    }
    return { flags, positional };
}

function fail(message) {
    console.error(`error: ${message}`);
    process.exitCode = 1;
}

async function confirm(message) {
    if (!process.stdin.isTTY) {
        throw new Error("Refusing to make changes in a non-interactive shell. Pass --yes to confirm.");
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`${message} [y/N] `);
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
}

function hostLabel(id) {
    return HOSTS[id]?.label ?? id;
}

function printTable(rows, headers) {
    const widths = headers.map((header, index) =>
        Math.max(header.length, ...rows.map(row => String(row[index] ?? "").length))
    );
    console.log(headers.map((header, index) => header.padEnd(widths[index])).join("  "));
    console.log(headers.map((_, index) => "-".repeat(widths[index])).join("  "));
    for (const row of rows) {
        console.log(row.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  "));
    }
}

async function chooseHosts(requested, { includeAll = true } = {}) {
    const config = await loadConfig();
    const detected = await detectHosts(config.sources);
    const installed = detected.filter(host => host.installed);

    if (typeof requested === "string" && requested !== "all") {
        if (!HOSTS[requested]) throw new Error(`Unknown host: ${requested}`);
        return { hosts: [requested], detected };
    }
    if (requested === "all") {
        if (!includeAll) throw new Error("--host all is not supported here");
        if (installed.length === 0) throw new Error("No supported mods were detected");
        return { hosts: installed.map(host => host.id), detected };
    }
    if (installed.length === 1) {
        return { hosts: [installed[0].id], detected };
    }
    const choices = installed.length > 0 ? installed : detected;
    if (choices.length === 0) {
        throw new Error("No supported mod was detected. Pass --host and --source explicitly.");
    }
    if (process.stdin.isTTY) {
        console.log(installed.length > 0 ? "Detected mods:" : "No mod is installed yet. Choose one to install:");
        choices.forEach((host, index) => {
            const suffix = host.installed ? host.configDir : "not installed";
            console.log(`  ${index + 1}. ${host.label} (${suffix})`);
        });
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question(`Choose a mod [1-${choices.length}]: `);
        rl.close();
        const index = Number.parseInt(answer, 10) - 1;
        if (index < 0 || index >= choices.length) throw new Error("Invalid selection");
        return { hosts: [choices[index].id], detected };
    }
    throw new Error(`Multiple mods detected (${detected.map(h => h.id).join(", ")}). Pass --host <id>.`);
}

function printPackageSummary(pkg) {
    const s = pkg.summary;
    console.log(`${s.name} ${s.version}  (${s.id})`);
    if (s.author) console.log(`by ${s.author}`);
    if (s.description) console.log(s.description);
    console.log(`Plugin folder: ${s.pluginName}`);
    console.log(`Files: ${s.fileCount} (${formatBytes(s.archiveSize)})`);
    if (Object.keys(s.compatibility).length > 0) {
        console.log(`Compatibility: ${Object.entries(s.compatibility).map(([host, range]) => `${hostLabel(host)} ${range}`).join(", ")}`);
    }
    if (s.permissions.length > 0) {
        console.log(`Permissions: ${s.permissions.join(", ")}`);
    }
    if (s.hasNative) {
        console.log("WARNING: this package contains native code that runs in Discord's main process.");
    }
    for (const warning of pkg.warnings) console.log(`Warning: ${warning}`);
    for (const error of pkg.errors) console.log(`ERROR: ${error}`);
}

function printPlan(plan) {
    console.log(`Host:       ${plan.hostLabel}`);
    console.log(`Source:     ${plan.sourceDir}`);
    console.log(`Config:     ${plan.configDir}`);
    console.log(`Plugin dir: ${plan.pluginDir}`);
    console.log(`Build:      ${plan.artifact}`);
    console.log(`Deploy:     ${plan.configArtifact}`);
    console.log(`Discord:    ${plan.discord?.appAsar ?? "not found"}`);
}

async function loadAndReport(path) {
    const pkg = await loadPackage(path);
    printPackageSummary(pkg);
    if (pkg.errors.length > 0) {
        throw new Error(`Package is not valid:\n- ${pkg.errors.join("\n- ")}`);
    }
    return pkg;
}

async function commandPack(flags, positional) {
    const dir = positional[0];
    if (!dir) throw new Error("Usage: dcplugin pack <plugin-directory> [-o output.dcplugin]");
    const result = await packDirectory(dir, flags.output ?? null);
    console.log(`Wrote ${result.output}`);
    console.log(`${result.fileCount} files, ${formatBytes(result.size)}`);
    for (const warning of result.warnings) console.log(`Warning: ${warning}`);
}

async function commandInspect(flags, positional) {
    const file = positional[0];
    if (!file) throw new Error("Usage: dcplugin inspect <file.dcplugin> [--json]");
    const pkg = await loadPackage(file);
    if (flags.json) {
        console.log(JSON.stringify({
            ...pkg.summary,
            errors: pkg.errors,
            warnings: pkg.warnings
        }, null, 4));
    } else {
        printPackageSummary(pkg);
        if (pkg.errors.length > 0) process.exitCode = 1;
    }
}

async function commandInstall(flags, positional) {
    const file = positional[0];
    if (!file) {
        throw new Error("Usage: dcplugin install <file.dcplugin> [--host <id|all>] [--source <dir>] [--yes]");
    }

    const pkg = await loadAndReport(file);
    const { hosts, detected } = await chooseHosts(flags.host);
    if (flags.source && hosts.length > 1) {
        throw new Error("--source can only be used with a single --host");
    }

    const config = await loadConfig();
    const plans = [];
    for (const hostId of hosts) {
        const plan = await planInstall(pkg, {
            hostId,
            sourceDir: flags.source ? resolve(flags.source) : undefined,
            config
        });
        plans.push(plan);
    }

    console.log("");
    for (const plan of plans) printPlan(plan);

    const native = pkg.summary.hasNative || Boolean(pkg.manifest.native);
    if (native && !flags["allow-native"]) {
        throw new Error("This package contains native code. Review it, then rerun with --allow-native.");
    }
    if (!pkg.manifest.integrity && !flags["allow-unverified"]) {
        throw new Error("This package has no integrity map. Rerun with --allow-unverified only if you trust its source.");
    }

    if (flags["dry-run"]) {
        console.log("\nDry run: no files were changed.");
        return;
    }

    if (!flags.yes) {
        const ok = await confirm(`Install ${pkg.manifest.name} into ${plans.map(p => p.hostLabel).join(", ")}? This rebuilds the mod.`);
        if (!ok) {
            console.log("Cancelled.");
            return;
        }
    }

    for (const hostId of hosts) {
        console.log(`\n=== ${hostLabel(hostId)} ===`);
        const result = await installPackage(pkg, {
            hostId,
            sourceDir: flags.source ? resolve(flags.source) : undefined,
            allowNative: Boolean(flags["allow-native"]),
            allowUnverified: Boolean(flags["allow-unverified"]),
            force: Boolean(flags.force),
            buildOnly: Boolean(flags["build-only"]),
            skipBuild: Boolean(flags["skip-build"]),
            archivePath: resolve(file),
            onLog: message => console.log(message)
        });
        if (result.deployed) {
            console.log(`Installed ${pkg.manifest.name} into ${hostLabel(hostId)}.`);
            console.log(`Discord now loads: ${result.deployment?.patcher ?? "?"}`);
        } else if (result.buildOnly) {
            console.log(`Build finished for ${hostLabel(hostId)}; nothing was deployed.`);
        } else if (result.skippedBuild) {
            console.log(`Copied ${pkg.manifest.name} into the ${hostLabel(hostId)} source tree; no build was run.`);
        }
    }

    if (!flags["build-only"] && !flags["skip-build"]) {
        console.log("\nClose and reopen Discord to load the new build.");
    }
}

async function commandList(flags) {
    const state = await loadState();
    const rows = [];
    for (const [hostId, host] of Object.entries(state.hosts)) {
        for (const pkg of Object.values(host.packages ?? {})) {
            rows.push([
                hostLabel(hostId),
                pkg.name,
                pkg.version,
                pkg.pluginName,
                pkg.archive ?? "-"
            ]);
        }
    }
    if (flags.json) {
        console.log(JSON.stringify(state, null, 4));
        return;
    }
    if (rows.length === 0) {
        console.log("No packages are recorded as installed.");
        return;
    }
    printTable(rows, ["Host", "Package", "Version", "Folder", "Archive"]);
}

async function commandRemove(flags, positional) {
    const id = positional[0];
    if (!id) throw new Error("Usage: dcplugin remove <package-id> [--host <id>] [--yes]");
    const state = await loadState();
    const matches = [];
    for (const [hostId, host] of Object.entries(state.hosts)) {
        if (host.packages?.[id]) matches.push(hostId);
    }
    if (matches.length === 0) throw new Error(`No installed package with id: ${id}`);

    let hosts;
    if (flags.host === "all") {
        hosts = matches;
    } else if (flags.host) {
        if (!matches.includes(flags.host)) throw new Error(`${id} is not installed in ${hostLabel(flags.host)}`);
        hosts = [flags.host];
    } else if (matches.length === 1) {
        hosts = matches;
    } else {
        throw new Error(`Package exists in ${matches.map(hostLabel).join(", ")}. Pass --host.`);
    }

    if (!flags.yes) {
        const ok = await confirm(`Remove ${id} from ${hosts.map(hostLabel).join(", ")}? This rebuilds the mod.`);
        if (!ok) {
            console.log("Cancelled.");
            return;
        }
    }

    for (const hostId of hosts) {
        console.log(`\n=== ${hostLabel(hostId)} ===`);
        await removePackage({
            hostId,
            id,
            force: Boolean(flags.force),
            buildOnly: Boolean(flags["build-only"]),
            skipBuild: Boolean(flags["skip-build"]),
            onLog: message => console.log(message)
        });
    }
    console.log("\nClose and reopen Discord to apply the change.");
}

async function commandRepair(flags) {
    const state = await loadState();
    let hosts = [];
    if (flags.host === "all") {
        hosts = Object.keys(state.hosts).filter(host => Object.keys(state.hosts[host].packages ?? {}).length > 0);
    } else if (flags.host) {
        if (!HOSTS[flags.host]) throw new Error(`Unknown host: ${flags.host}`);
        hosts = [flags.host];
    } else {
        hosts = Object.keys(state.hosts).filter(host => Object.keys(state.hosts[host].packages ?? {}).length > 0);
    }
    if (hosts.length === 0) throw new Error("No installed packages to repair");

    if (!flags.yes) {
        const ok = await confirm(`Rebuild and reinstall ${hosts.map(hostLabel).join(", ")}?`);
        if (!ok) {
            console.log("Cancelled.");
            return;
        }
    }

    for (const hostId of hosts) {
        console.log(`\n=== ${hostLabel(hostId)} ===`);
        await repairHost({
            hostId,
            force: Boolean(flags.force),
            buildOnly: Boolean(flags["build-only"]),
            onLog: message => console.log(message)
        });
    }
    console.log("\nRepair finished. Close and reopen Discord.");
}

async function commandHosts(flags) {
    const config = await loadConfig();
    const hosts = await detectHosts(config.sources);
    if (flags.json) {
        console.log(JSON.stringify(hosts, null, 4));
        return;
    }
    const rows = hosts.map(host => [
        host.label,
        host.installed ? "yes" : "no",
        host.hasPatcher ? "yes" : "no",
        host.source ?? "-",
        host.deploy,
        host.commit ? host.commit.slice(0, 8) : "-"
    ]);
    printTable(rows, ["Host", "Installed", "Patcher", "Source", "Deploy", "Commit"]);
}

async function commandSource(flags, positional) {
    const config = await loadConfig();
    if (positional.length === 0) {
        const rows = HOST_IDS.map(hostId => [
            hostLabel(hostId),
            config.sources[hostId] ?? "-",
            hostSourceDir(hostId)
        ]);
        printTable(rows, ["Host", "Configured source", "Default source"]);
        return;
    }
    const hostId = positional[0];
    if (!HOSTS[hostId]) throw new Error(`Unknown host: ${hostId}`);
    if (positional.length === 1) {
        const source = config.sources[hostId] ?? null;
        const meta = hostId === "testcord" ? await readHostMeta(hostId) : null;
        console.log(`${hostLabel(hostId)}:`);
        console.log(`  configured: ${source ?? "(none)"}`);
        console.log(`  default:    ${hostSourceDir(hostId)}`);
        if (meta?.data?.hash) console.log(`  installed:  ${meta.data.hash}`);
        return;
    }
    const dir = resolve(positional[1]);
    if (!(await looksLikeSource(dir, hostId))) {
        throw new Error(`That does not look like a ${hostLabel(hostId)} source tree: ${dir}`);
    }
    config.sources[hostId] = dir;
    await saveConfig(config);
    console.log(`Saved ${hostLabel(hostId)} source: ${dir}`);
}

async function commandDoctor(flags) {
    const config = await loadConfig();
    const state = await loadState();
    const hosts = await detectHosts(config.sources);
    const git = await ensureGit();
    const npm = await npmVersion();
    const pnpm = await which("pnpm");
    const discord = await isDiscordRunning();
    const asar = await findDiscordAsar();

    console.log(`dcplugin:  ${await version()}`);
    console.log(`Node:      ${process.versions.node} (${process.execPath})`);
    console.log(`Platform:  ${process.platform} ${process.arch}`);
    console.log(`npm:       ${npm ?? "not found"}`);
    console.log(`pnpm:      ${pnpm ?? "not on PATH (will install a local copy if needed)"}`);
    console.log(`git:       ${git?.version ?? "not found (source archives will be used)"}`);
    console.log(`Discord:   ${discord.running ? `running (${discord.names.join(", ")})` : "not running"}`);
    console.log(`app.asar:  ${asar ?? "not found"}`);
    console.log(`resources: ${asar ? dirname(asar) : "not found"}`);
    console.log("");
    const rows = hosts.map(host => [
        host.label,
        host.installed ? "yes" : "no",
        host.hasPatcher ? "yes" : "no",
        host.configDir,
        host.source ?? "-",
        host.version ?? "-"
    ]);
    printTable(rows, ["Host", "Detected", "Patcher", "Config dir", "Source", "Version"]);

    const installed = Object.values(state.hosts).flatMap(host => Object.values(host.packages ?? {}));
    console.log(`\nRecorded packages: ${installed.length}`);
    for (const pkg of installed) {
        console.log(`  ${pkg.name} ${pkg.version} -> ${pkg.pluginName}`);
    }

    console.log("\nReminder: third-party Discord mods carry a ToS/account risk, and .dcplugin files contain executable code.");
}

async function commandOpen(flags, positional) {
    const file = positional[0];
    if (!file) throw new Error("Usage: dcplugin open <file.dcplugin>");
    const absolute = resolve(file);
    const pkg = await loadPackage(absolute);
    if (pkg.errors.length > 0) {
        throw new Error(`Package is not valid:\n- ${pkg.errors.join("\n- ")}`);
    }
    const { startUiServer } = await import("../src/ui-server.mjs");
    const server = await startUiServer({ openFile: absolute, openBrowser: !flags["no-open"] });
    console.log(`Opened the installer UI at ${server.url}`);
    console.log("Press Ctrl+C to stop the local server.");
}

async function commandUi(flags) {
    const { startUiServer } = await import("../src/ui-server.mjs");
    const server = await startUiServer({ openBrowser: !flags["no-open"] });
    console.log(`dcplugin UI: ${server.url}`);
    console.log("Press Ctrl+C to stop the local server.");
}

async function version() {
    const pkg = await readJson(join(HERE, "..", "package.json"));
    return pkg.version;
}

function help() {
    console.log(`dcplugin ${"0.1.0"} - install .dcplugin packages into Discord client mods

Usage:
  dcplugin pack <dir> [-o file.dcplugin]
  dcplugin inspect <file.dcplugin> [--json]
  dcplugin install <file.dcplugin> [--host <id|all>] [--source <dir>]
                                  [--yes] [--dry-run] [--build-only]
                                  [--allow-native] [--allow-unverified] [--force]
  dcplugin open <file.dcplugin>
  dcplugin ui [--no-open]
  dcplugin list [--json]
  dcplugin remove <id> [--host <id|all>] [--yes]
  dcplugin repair [--host <id|all>] [--yes]
  dcplugin hosts [--json]
  dcplugin source [<host>] [<dir>]
  dcplugin doctor
  dcplugin version

Supported hosts: ${HOST_IDS.map(hostLabel).join(", ")}

The install command copies the plugin into the mod's source tree, rebuilds the
mod, installs the build into the mod's normal config directory, and points
Discord's app.asar at it. Close Discord before installing.`);
}

async function main() {
    const argv = process.argv.slice(2);
    if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
        help();
        return;
    }
    let [command, ...rest] = argv;

    // Double-clicking a package should do the friendly thing.
    if (command.toLowerCase().endsWith(".dcplugin")) {
        rest = [command, ...rest];
        command = "open";
    }

    const { flags, positional } = parseArgs(rest);

    if (flags.help) {
        help();
        return;
    }
    await ensureNodeVersion();

    switch (command) {
        case "pack": return commandPack(flags, positional);
        case "inspect": return commandInspect(flags, positional);
        case "install": return commandInstall(flags, positional);
        case "open": return commandOpen(flags, positional);
        case "ui": return commandUi(flags);
        case "list": return commandList(flags);
        case "remove": return commandRemove(flags, positional);
        case "repair": return commandRepair(flags);
        case "hosts": return commandHosts(flags);
        case "source": return commandSource(flags, positional);
        case "doctor": return commandDoctor(flags);
        case "version": console.log(await version()); return;
        default:
            throw new Error(`Unknown command: ${command}. Run \`dcplugin help\`.`);
    }
}

main().catch(error => {
    fail(error.message);
});
