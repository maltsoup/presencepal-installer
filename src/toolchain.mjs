import { execFile, spawn } from "node:child_process";
import { access, chmod, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { dcpluginDataDir, findPnpmCached, isWindows, readPackageJson } from "./hosts.mjs";
import { compareVersions, ensureDir, exists } from "./util.mjs";

const execFileAsync = promisify(execFile);

async function isExecutable(path) {
    try {
        await access(path, fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export async function which(command) {
    try {
        const { stdout } = await execFileAsync(isWindows() ? "where" : "which", [command]);
        return stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
    } catch {
        return null;
    }
}

/**
 * Run a child process, streaming complete lines.
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string, env?: Record<string,string>, onLine?: (line: {stream: string, text: string}) => void, timeoutMs?: number, shell?: boolean}} [options]
 */
export function run(command, args, options = {}) {
    const { cwd, env, onLine, timeoutMs, shell = false } = options;
    const nodeDir = dirname(process.execPath);
    const inheritedPath = env?.PATH ?? process.env.PATH ?? "";
    const path = inheritedPath.split(delimiter).includes(nodeDir)
        ? inheritedPath
        : `${nodeDir}${delimiter}${inheritedPath}`;
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(command, args, {
                cwd,
                env: { ...process.env, ...env, PATH: path },
                stdio: ["ignore", "pipe", "pipe"],
                shell,
                windowsHide: true
            });
        } catch (error) {
            reject(error);
            return;
        }

        let stdout = "";
        let stderr = "";
        let settled = false;
        let timer = null;

        const emit = (stream, chunk) => {
            const text = chunk.toString();
            if (stream === "stdout") stdout += text;
            else stderr += text;
            if (onLine) {
                for (const line of text.split(/\r?\n/)) {
                    if (line.length > 0) onLine({ stream, text: line });
                }
            }
        };

        child.stdout?.on("data", chunk => emit("stdout", chunk));
        child.stderr?.on("data", chunk => emit("stderr", chunk));

        if (timeoutMs) {
            timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                child.kill("SIGTERM");
                reject(new Error(`Command timed out after ${timeoutMs} ms: ${command} ${args.join(" ")}`));
            }, timeoutMs);
        }

        child.on("error", error => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            reject(error);
        });

        child.on("close", code => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (code === 0) {
                resolve({ stdout, stderr, code });
            } else {
                const error = new Error(
                    `Command failed with exit code ${code}: ${command} ${args.join(" ")}`
                );
                error.exitCode = code;
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
            }
        });
    });
}

export async function nodeVersion() {
    return process.versions.node;
}

export async function ensureNodeVersion() {
    const major = Number.parseInt(process.versions.node.split(".")[0], 10);
    if (!Number.isFinite(major) || major < 22) {
        throw new Error(`Node.js 22 or newer is required (found ${process.versions.node})`);
    }
}

export async function ensureGit() {
    const git = await which("git");
    if (!git) return null;
    try {
        const { stdout } = await execFileAsync(git, ["--version"]);
        return { path: git, version: stdout.trim() };
    } catch {
        return null;
    }
}

function npmCandidates() {
    const dir = dirname(process.execPath);
    return [
        join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
        join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
        join(dir, "..", "lib64", "node_modules", "npm", "bin", "npm-cli.js"),
        join(dir, "..", "node_modules", "npm", "bin", "npm-cli.js")
    ];
}

async function npmRun(args, options = {}) {
    for (const bundled of npmCandidates()) {
        if (await exists(bundled)) {
            return run(process.execPath, [bundled, ...args], options);
        }
    }
    const command = await which(isWindows() ? "npm.cmd" : "npm");
    if (command) {
        return run(command, args, { ...options, shell: isWindows() });
    }
    throw new Error(
        "npm was not found. Install Node.js with npm, set DCPLUGIN_PNPM to an existing pnpm executable, " +
        "or put pnpm on PATH."
    );
}

async function pnpmVersionAt(path) {
    try {
        let result;
        if (path.endsWith(".cjs") || path.endsWith(".mjs") || path.endsWith(".js")) {
            result = await run(process.execPath, [path, "--version"]);
        } else if (isWindows() && path.endsWith(".cmd")) {
            result = await run(path, ["--version"], { shell: true });
        } else {
            result = await run(path, ["--version"]);
        }
        return result.stdout.trim();
    } catch {
        return null;
    }
}

async function pnpmInvocationFor(path) {
    if (path.endsWith(".cjs") || path.endsWith(".mjs") || path.endsWith(".js")) {
        return { command: process.execPath, argsPrefix: [path], path };
    }
    if (isWindows()) {
        return { command: path, argsPrefix: [], path, shell: true };
    }
    if (await isExecutable(path)) {
        return { command: path, argsPrefix: [], path };
    }
    return { command: process.execPath, argsPrefix: [path], path };
}

function pnpmCandidates(dir) {
    return [
        join(dir, "node_modules", ".bin", isWindows() ? "pnpm.cmd" : "pnpm"),
        join(dir, "node_modules", "pnpm", "pnpm"),
        join(dir, "node_modules", "pnpm", "pnpm.exe"),
        join(dir, "node_modules", "pnpm", "bin", "pnpm.mjs"),
        join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
        join(dir, "node_modules", "pnpm", "bin", "pnpm.js")
    ];
}

async function findPnpmIn(dir) {
    for (const candidate of pnpmCandidates(dir)) {
        if (await exists(candidate)) return candidate;
    }
    return null;
}

async function installPnpm(version, onLog) {
    const dir = join(dcpluginDataDir(), "tools", `pnpm-${version}`);
    const existing = await findPnpmIn(dir);
    if (existing) {
        return { ...(await pnpmInvocationFor(existing)), version };
    }
    await ensureDir(dir);
    onLog?.(`Installing pnpm ${version} into ${dir}…`);
    await npmRun(["install", "--prefix", dir, `pnpm@${version}`, "--no-audit", "--no-fund", "--loglevel=error"], {
        onLine: line => {
            if (line.text.trim()) onLog?.(line.text);
        },
        timeoutMs: 10 * 60 * 1000
    });
    const binary = await findPnpmIn(dir);
    if (!binary) {
        throw new Error(`pnpm install finished but no pnpm executable was found in ${dir}`);
    }
    return { ...(await pnpmInvocationFor(binary)), version };
}

/**
 * Find a usable pnpm. Prefers an exact match for the source's `packageManager`
 * so the lockfile format always matches.
 * @returns {Promise<{command: string, argsPrefix: string[], path: string, version: string, shell?: boolean}>}
 */
export async function ensurePnpm({ hostId, sourceDir, onLog } = {}) {
    const pkg = sourceDir ? await readPackageJson(sourceDir) : null;
    const wanted = /^pnpm@([0-9][0-9A-Za-z.+-]*)$/.exec(pkg?.packageManager ?? "")?.[1] ?? null;

    const explicit = process.env.DCPLUGIN_PNPM;
    if (explicit) {
        const invocation = await pnpmInvocationFor(explicit);
        const version = await pnpmVersionAt(explicit);
        if (!version) throw new Error(`DCPLUGIN_PNPM is not a working pnpm: ${explicit}`);
        return { ...invocation, version };
    }

    if (hostId) {
        const cached = await findPnpmCached(hostId);
        if (cached) {
            const version = await pnpmVersionAt(cached);
            if (version && (!wanted || version === wanted)) {
                return { ...(await pnpmInvocationFor(cached)), version };
            }
        }
    }

    if (wanted) {
        const installed = await findPnpmIn(join(dcpluginDataDir(), "tools", `pnpm-${wanted}`));
        if (installed) {
            return { ...(await pnpmInvocationFor(installed)), version: wanted };
        }
    }

    const system = await which("pnpm");
    if (system) {
        const version = await pnpmVersionAt(system);
        if (version && (!wanted || version === wanted)) {
            return { ...(await pnpmInvocationFor(system)), version };
        }
        if (!wanted) {
            return { ...(await pnpmInvocationFor(system)), version: version ?? "unknown" };
        }
        onLog?.(`System pnpm is ${version ?? "unknown"}, but this source wants ${wanted}; installing the matching version…`);
    }

    if (wanted) {
        return { ...(await installPnpm(wanted, onLog)), version: wanted };
    }

    if (system) {
        const version = await pnpmVersionAt(system);
        return { ...(await pnpmInvocationFor(system)), version: version ?? "unknown" };
    }

    const fallback = await installPnpm("10", onLog);
    return { ...fallback, version: "10" };
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const shimPromises = new Map();

/**
 * Some build scripts (`"build": "pnpm depCheck && ..."`) invoke `pnpm` again.
 * Put a small shim on PATH so those nested calls use the exact pnpm that the
 * installer resolved, even when pnpm is not installed globally.
 */
export async function ensurePnpmOnPath(pnpm) {
    const key = [pnpm.command, ...(pnpm.argsPrefix ?? [])].join("\0");
    if (!shimPromises.has(key)) {
        shimPromises.set(key, (async () => {
            const dir = join(dcpluginDataDir(), "tools", "bin");
            await ensureDir(dir);
            const command = pnpm.command;
            const args = pnpm.argsPrefix ?? [];
            if (isWindows()) {
                const prefix = [command, ...args]
                    .map(value => `"${String(value).replace(/"/g, '""')}"`)
                    .join(" ");
                const script = ["@echo off", `${prefix} %*`, ""].join("\r\n");
                await writeFile(join(dir, "pnpm.cmd"), script);
            } else {
                const prefix = [command, ...args].map(shellQuote).join(" ");
                const script = [
                    "#!/bin/sh",
                    `exec ${prefix} "$@"`,
                    ""
                ].join("\n");
                const file = join(dir, "pnpm");
                await writeFile(file, script);
                await chmod(file, 0o755);
            }
            return dir;
        })());
    }
    return shimPromises.get(key);
}

export async function pnpmEnv(pnpm, extra = {}) {
    const binDir = await ensurePnpmOnPath(pnpm);
    const nodeDir = dirname(process.execPath);
    return {
        ...extra,
        PATH: `${binDir}${delimiter}${nodeDir}${delimiter}${process.env.PATH ?? ""}`
    };
}

export async function runPnpm(pnpm, args, options = {}) {
    return run(pnpm.command, [...pnpm.argsPrefix, ...args], {
        ...options,
        shell: pnpm.shell ?? false
    });
}

export async function ensurePnpmTools(options) {
    const pnpm = await ensurePnpm(options);
    if (options?.onLog) {
        options.onLog(`Using pnpm ${pnpm.version} (${pnpm.path})`);
    }
    return pnpm;
}

export async function npmVersion() {
    try {
        const { stdout } = await npmRun(["--version"]);
        return stdout.trim();
    } catch {
        return null;
    }
}

export function comparePnpm(a, b) {
    return compareVersions(a, b);
}
