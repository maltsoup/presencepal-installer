import { createHash, randomBytes } from "node:crypto";
import {
    access,
    copyFile,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
    stat,
    writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function sha256(data) {
    return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(path) {
    return sha256(await readFile(path));
}

export function randomId(bytes = 16) {
    return randomBytes(bytes).toString("hex");
}

export async function exists(path) {
    try {
        await access(path, fsConstants.F_OK);
        return true;
    } catch {
        return false;
    }
}

export async function ensureDir(path) {
    await mkdir(path, { recursive: true });
}

export async function readJson(path) {
    return JSON.parse(await readFile(path, "utf8"));
}

/** Write JSON atomically so a crash never leaves a half-written state file. */
export async function writeJson(path, value) {
    await ensureDir(dirname(path));
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(value, null, 4)}\n`);
    await rename(tmp, path);
}

export async function writeFileAtomic(path, data) {
    await ensureDir(dirname(path));
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, path);
}

export async function rmrf(path) {
    await rm(path, { recursive: true, force: true });
}

export async function copyDir(src, dest, filter = () => true) {
    await ensureDir(dest);
    for (const entry of await readdir(src, { withFileTypes: true })) {
        if (!filter(entry)) continue;
        const from = join(src, entry.name);
        const to = join(dest, entry.name);
        if (entry.isDirectory()) {
            await copyDir(from, to, filter);
        } else if (entry.isFile()) {
            await copyFile(from, to);
        }
    }
}

export function toPosix(path) {
    return path.split(sep).join("/");
}

export function isInside(parent, child) {
    const rel = relative(resolve(parent), resolve(child));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Validate a path taken from an untrusted archive.
 * Rejects absolute paths, drive letters, backslashes and any `..` segment.
 */
export function assertSafeRelativePath(path, label = "path") {
    if (typeof path !== "string" || path.length === 0) {
        throw new Error(`${label} is empty`);
    }
    if (path.length > 255) {
        throw new Error(`${label} is too long`);
    }
    if (path.includes("\0")) {
        throw new Error(`${label} contains a NUL byte`);
    }
    if (path.includes("\\")) {
        throw new Error(`${label} contains a backslash: ${path}`);
    }
    if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
        throw new Error(`${label} is absolute: ${path}`);
    }
    const parts = path.split("/");
    if (parts.some(part => part === "" || part === "." || part === "..")) {
        throw new Error(`${label} contains an unsafe segment: ${path}`);
    }
    return path;
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "?";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function stamp(date = new Date()) {
    const pad = n => String(n).padStart(2, "0");
    return [
        date.getFullYear(),
        pad(date.getMonth() + 1),
        pad(date.getDate()),
        "-",
        pad(date.getHours()),
        pad(date.getMinutes()),
        pad(date.getSeconds())
    ].join("");
}

export async function pathSize(path) {
    try {
        const s = await stat(path);
        return s.isFile() ? s.size : 0;
    } catch {
        return 0;
    }
}

/** Simple semver comparison. Returns -1, 0 or 1. */
export function compareVersions(a, b) {
    const parse = value => String(value).replace(/^v/, "").split(/[.+-]/).slice(0, 3).map(n => {
        const parsed = Number.parseInt(n, 10);
        return Number.isFinite(parsed) ? parsed : 0;
    });
    const left = parse(a);
    const right = parse(b);
    for (let i = 0; i < 3; i++) {
        if (left[i] > right[i]) return 1;
        if (left[i] < right[i]) return -1;
    }
    return 0;
}

/**
 * Minimal semver range support for manifest compatibility hints.
 * Supports `*`, exact versions, comparators (>=, >, <=, <, =), ^ and ~,
 * joined by spaces (AND) or `||` (OR).
 */
export function satisfiesVersion(version, range) {
    if (!range || range === "*" || range === "any") return true;
    const alternatives = String(range).split("||").map(part => part.trim()).filter(Boolean);
    return alternatives.some(alt => {
        const checks = alt.split(/\s+/).filter(Boolean);
        return checks.every(check => {
            const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+(?:\.\d+){0,2})$/.exec(check);
            if (!match) return true;
            const [, op = "=", raw] = match;
            const cmp = compareVersions(version, raw);
            switch (op) {
                case ">=": return cmp >= 0;
                case ">": return cmp > 0;
                case "<=": return cmp <= 0;
                case "<": return cmp < 0;
                case "^": {
                    const major = Number.parseInt(raw.split(".")[0], 10);
                    return cmp >= 0 && compareVersions(version, `${major + 1}.0.0`) < 0;
                }
                case "~": {
                    const [major, minor = 0] = raw.split(".").map(n => Number.parseInt(n, 10));
                    return cmp >= 0 && compareVersions(version, `${major}.${minor + 1}.0`) < 0;
                }
                default: return cmp === 0;
            }
        });
    });
}

export async function readFileIfExists(path, encoding = "utf8") {
    try {
        return await readFile(path, encoding);
    } catch {
        return null;
    }
}

export async function atomicCopyFile(src, dest) {
    await ensureDir(dirname(dest));
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    await copyFile(src, tmp);
    await rename(tmp, dest);
}

export async function touch(path) {
    const handle = await open(path, "a");
    await handle.close();
}
