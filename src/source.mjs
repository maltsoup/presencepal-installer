import { gunzipSync } from "node:zlib";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOSTS, hostSourceDir, looksLikeSource, readPackageJson, sourceVersion } from "./hosts.mjs";
import { ensureDir, exists, readJson, writeJson } from "./util.mjs";
import { ensureGit, run } from "./toolchain.mjs";

const MAX_DOWNLOAD = 256 * 1024 * 1024;

async function fetchBuffer(url, onLog) {
    onLog?.(`Downloading ${url}`);
    const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(120_000),
        headers: { "User-Agent": "dcplugin/0.1 (+https://github.com/)" }
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} for ${url}`);
    }
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_DOWNLOAD) throw new Error(`Download is too large: ${url}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_DOWNLOAD) throw new Error(`Download is too large: ${url}`);
    if (buffer.length === 0) throw new Error(`Download is empty: ${url}`);
    return buffer;
}

function parseOctal(buffer) {
    const text = buffer.toString("ascii").replace(/\0.*$/, "").trim();
    if (!text) return 0;
    if (/^[0-7]+$/.test(text)) return Number.parseInt(text, 8);
    // GNU base-256 encoding
    if (buffer[0] & 0x80) {
        let value = 0;
        for (const byte of buffer) value = value * 256 + byte;
        return value;
    }
    return 0;
}

function paxRecords(buffer) {
    const records = {};
    let offset = 0;
    while (offset < buffer.length) {
        const space = buffer.indexOf(0x20, offset);
        if (space < 0) break;
        const length = Number.parseInt(buffer.subarray(offset, space).toString("ascii"), 10);
        if (!Number.isFinite(length) || length <= 0 || offset + length > buffer.length) break;
        const record = buffer.subarray(space + 1, offset + length - 1).toString("utf8");
        const eq = record.indexOf("=");
        if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
        offset += length;
    }
    return records;
}

/**
 * Extract a tar.gz buffer into a directory, stripping the archive's top-level
 * directory and rejecting symlinks and unsafe paths.
 */
export async function extractTarGz(buffer, destination) {
    const tar = gunzipSync(buffer);
    await ensureDir(destination);

    let pointer = 0;
    let nextPaxPath = null;
    let nextLongName = null;
    let count = 0;
    let total = 0;

    while (pointer + 512 <= tar.length) {
        const header = tar.subarray(pointer, pointer + 512);
        if (header.every(byte => byte === 0)) break;

        const nameField = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
        const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
        const size = parseOctal(header.subarray(124, 136));
        const type = String.fromCharCode(header[156] || 0);
        const mode = parseOctal(header.subarray(100, 108));

        pointer += 512;
        if (pointer + size > tar.length) throw new Error("Tar archive is truncated");
        const data = tar.subarray(pointer, pointer + size);
        pointer += Math.ceil(size / 512) * 512;

        if (type === "x") {
            const records = paxRecords(data);
            if (records.path) nextPaxPath = records.path;
            continue;
        }
        if (type === "g") continue;
        if (type === "L") {
            nextLongName = data.toString("utf8").replace(/\0.*$/, "");
            continue;
        }
        if (type === "K") continue;

        let name = nextPaxPath ?? nextLongName ?? (prefix ? `${prefix}/${nameField}` : nameField);
        nextPaxPath = null;
        nextLongName = null;

        name = name.replace(/^\.\//, "");
        if (!name || name === ".") continue;
        const parts = name.split("/");
        if (parts.length > 1) {
            name = parts.slice(1).join("/");
        } else {
            continue;
        }
        if (!name) continue;

        if (type === "5") continue;

        if (type === "1") {
            throw new Error(`Hard links are not supported: ${name}`);
        }
        if (type === "2") {
            throw new Error(`Symlinks are not supported: ${name}`);
        }
        if (type !== "0" && type !== "\0") continue;

        if (++count > 20_000) throw new Error("Tar archive contains too many files");
        total += data.length;
        if (total > MAX_DOWNLOAD) throw new Error("Tar archive expands to too much data");

        const target = join(destination, name);
        await ensureDir(dirname(target));
        await writeFile(target, data);
        if (mode & 0o111) {
            try {
                const { chmod } = await import("node:fs/promises");
                await chmod(target, 0o755);
            } catch {
                // not fatal
            }
        }
    }

    return destination;
}

function githubParts(repo) {
    const match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(repo);
    return match ? { owner: match[1], name: match[2] } : null;
}

function archiveUrls(hostId, commit) {
    const host = HOSTS[hostId];
    if (host.repoKind === "github") {
        const github = githubParts(host.repo);
        if (!github) throw new Error(`Could not parse GitHub repository: ${host.repo}`);
        const base = `https://codeload.github.com/${github.owner}/${github.name}/tar.gz`;
        if (commit) return [`${base}/${commit}`];
        return [`${base}/refs/heads/main`, `${base}/refs/heads/master`];
    }
    const match = /^(https?:\/\/[^/]+\/[^/]+(?:\/[^/]+)?)\/?$/.exec(host.repo.replace(/\.git$/, ""));
    if (!match) throw new Error(`Could not parse GitLab repository: ${host.repo}`);
    const base = match[1];
    const name = host.repo.split("/").filter(Boolean).pop().replace(/\.git$/, "");
    if (commit) {
        return [`${base}/-/archive/${commit}/${name}-${commit}.tar.gz`];
    }
    return [
        `${base}/-/archive/main/${name}-main.tar.gz`,
        `${base}/-/archive/master/${name}-master.tar.gz`
    ];
}

async function downloadSource(hostId, destination, commit, onLog) {
    await ensureDir(destination);
    const urls = archiveUrls(hostId, commit);
    const errors = [];
    for (const url of urls) {
        try {
            const buffer = await fetchBuffer(url, onLog);
            await extractTarGz(buffer, destination);
            if (await looksLikeSource(destination, hostId)) {
                return { dir: destination, downloaded: true };
            }
            errors.push(`${url}: archive did not contain a source tree`);
        } catch (error) {
            errors.push(`${url}: ${error.message}`);
        }
    }
    throw new Error(`Could not download ${HOSTS[hostId].label} source:\n- ${errors.join("\n- ")}`);
}

async function git(sourceDir, args, options = {}) {
    return run("git", ["-C", sourceDir, ...args], {
        ...options,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
}

async function gitHead(sourceDir) {
    try {
        const { stdout } = await git(sourceDir, ["rev-parse", "HEAD"]);
        return stdout.trim();
    } catch {
        return null;
    }
}

async function gitDirtyTracked(sourceDir) {
    try {
        const { stdout } = await git(sourceDir, ["status", "--porcelain", "--untracked-files=no"]);
        return stdout.trim().length > 0;
    } catch {
        return false;
    }
}

async function pinCommit(sourceDir, commit, onLog) {
    const head = await gitHead(sourceDir);
    if (!head) return { changed: false, head };
    const dirty = await gitDirtyTracked(sourceDir);
    if (head === commit) {
        if (dirty) onLog?.("Source has tracked local changes; building the current tree at the recorded commit.");
        return { changed: false, head };
    }
    if (dirty) {
        throw new Error(
            "The mod source has tracked local changes, " +
            `so it cannot be safely moved from ${head.slice(0, 8)} to ${commit.slice(0, 8)}. ` +
            "Commit or discard those changes, or reinstall the mod's own source, then try again."
        );
    }
    try {
        await git(sourceDir, ["fetch", "--depth", "1", "origin", commit], { timeoutMs: 180_000 });
    } catch {
        try {
            await git(sourceDir, ["fetch", "origin"], { timeoutMs: 300_000 });
        } catch {
            // checkout may still work if the commit is already local
        }
    }
    try {
        await git(sourceDir, ["checkout", "--detach", commit], { timeoutMs: 120_000 });
        return { changed: true, head: commit };
    } catch (error) {
        throw new Error(`Could not check out ${commit.slice(0, 8)}: ${error.message}`);
    }
}

async function cloneSource(hostId, destination, commit, onLog) {
    await ensureDir(dirname(destination));
    if (await exists(destination)) {
        const contents = await readdir(destination).catch(() => []);
        if (contents.length > 0) {
            throw new Error(`Source directory is not empty: ${destination}`);
        }
    }
    const host = HOSTS[hostId];
    onLog?.(`Cloning ${host.repo} into ${destination}…`);
    await run("git", ["clone", "--depth", "1", host.repo, destination], {
        timeoutMs: 300_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        onLine: line => onLog?.(line.text)
    });
    if (commit) {
        await pinCommit(destination, commit, onLog);
    }
    return { dir: destination, cloned: true };
}

/**
 * Ensure a source checkout exists for a host.
 * @returns {Promise<{dir: string, cloned?: boolean, downloaded?: boolean, changed?: boolean, commit: string|null, version: string|null, warnings: string[]}>}
 */
export async function ensureSource(hostId, options = {}) {
    const { explicit, commit, onLog, allowDownload = true } = options;
    const warnings = [];
    let dir = explicit ?? null;
    let cloned = false;
    let downloaded = false;
    let changed = false;

    if (dir && !(await looksLikeSource(dir, hostId))) {
        throw new Error(`The source directory does not look like ${HOSTS[hostId].label}: ${dir}`);
    }

    if (!dir) {
        const candidate = hostSourceDir(hostId);
        if (await looksLikeSource(candidate, hostId)) {
            dir = candidate;
        }
    }

    if (!dir) {
        const git = await ensureGit();
        const candidate = hostSourceDir(hostId);
        if (git) {
            await cloneSource(hostId, candidate, commit, onLog);
            dir = candidate;
            cloned = true;
        } else if (allowDownload) {
            onLog?.("git was not found; downloading a source archive instead.");
            await downloadSource(hostId, candidate, commit, onLog);
            dir = candidate;
            downloaded = true;
            if (commit) {
                warnings.push("git is not installed, so the source may not match the installed commit exactly");
            }
        } else {
            throw new Error("git is required to create a source checkout");
        }
    }

    if (dir && commit) {
        const git = await ensureGit();
        if (git) {
            if (await exists(join(dir, ".git"))) {
                const result = await pinCommit(dir, commit, onLog);
                changed = result.changed;
                if (result.warning) warnings.push(result.warning);
            }
        }
    }

    return {
        dir,
        cloned,
        downloaded,
        changed,
        commit: dir ? await gitHead(dir) : null,
        version: dir ? await sourceVersion(dir) : null,
        warnings
    };
}

export async function sourceInfo(sourceDir) {
    const pkg = await readPackageJson(sourceDir);
    const meta = await readJson(join(sourceDir, "package.json")).catch(() => null);
    return {
        dir: sourceDir,
        name: pkg?.name ?? null,
        version: pkg?.version ?? null,
        packageManager: pkg?.packageManager ?? null,
        scripts: Object.keys(pkg?.scripts ?? {}),
        hasLockfile: await exists(join(sourceDir, "pnpm-lock.yaml")),
        meta
    };
}

export async function readSourceFile(sourceDir, relative) {
    return readFile(join(sourceDir, relative), "utf8");
}

export async function writeSourceJson(sourceDir, relative, value) {
    await writeJson(join(sourceDir, relative), value);
}
