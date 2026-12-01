import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createZip, readZip } from "./zip.mjs";
import { summarizePackage, validateManifest, verifyIntegrity } from "./manifest.mjs";
import { assertSafeRelativePath, ensureDir, readJson, sha256, writeJson } from "./util.mjs";

export const PACKAGE_EXTENSION = ".dcplugin";

const SKIP_DIRS = new Set([
    ".git",
    ".github",
    ".hg",
    ".svn",
    ".vscode",
    ".idea",
    "node_modules",
    "dist",
    "build",
    "coverage",
    "__pycache__",
    ".cache",
    ".parcel-cache"
]);

const SKIP_FILES = new Set([
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    ".env",
    ".env.local",
    ".env.development",
    ".env.production",
    ".npmrc",
    ".pnpmrc",
    ".yarnrc",
    ".yarnrc.yml",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock"
]);

function shouldSkipFile(name) {
    return SKIP_FILES.has(name)
        || name.endsWith(".dcplugin")
        || name.endsWith(".bak")
        || name.endsWith(".log")
        || name.endsWith(".tmp")
        || name.endsWith(".pem")
        || name.endsWith(".key")
        || name.startsWith(".#");
}

async function collectPayload(root) {
    const files = new Map();
    let total = 0;

    async function walk(dir, prefix) {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;

            if (entry.isSymbolicLink()) {
                throw new Error(`Refusing to package a symlink: ${rel}`);
            }
            if (entry.isDirectory()) {
                if (SKIP_DIRS.has(entry.name)) continue;
                await walk(full, rel);
                continue;
            }
            if (!entry.isFile()) continue;
            if (entry.name === "plugin.json" || shouldSkipFile(entry.name)) continue;

            assertSafeRelativePath(rel, "Plugin file");
            const info = await stat(full);
            if (info.size > 32 * 1024 * 1024) {
                throw new Error(`File is too large to package: ${rel}`);
            }
            total += info.size;
            if (total > 128 * 1024 * 1024) {
                throw new Error("Plugin payload is larger than 128 MB");
            }
            files.set(rel, await readFile(full));
        }
    }

    await walk(resolve(root), "");
    return files;
}

/**
 * Build a .dcplugin archive from a directory containing plugin.json.
 */
export async function packDirectory(dir, output, options = {}) {
    const root = resolve(dir);
    const manifestPath = join(root, "plugin.json");
    let raw;
    try {
        raw = await readJson(manifestPath);
    } catch (error) {
        throw new Error(`Could not read ${manifestPath}: ${error.message}`);
    }

    const { manifest, errors, warnings } = validateManifest(raw);
    if (errors.length > 0) {
        throw new Error(`Invalid plugin.json:\n- ${errors.join("\n- ")}`);
    }

    const payload = await collectPayload(root);
    if (!payload.has(manifest.entry)) {
        throw new Error(`Entry file is missing: ${manifest.entry}`);
    }
    if (manifest.styles && !payload.has(manifest.styles)) {
        throw new Error(`Styles file is missing: ${manifest.styles}`);
    }
    if (manifest.native && !payload.has(manifest.native)) {
        throw new Error(`Native file is missing: ${manifest.native}`);
    }
    if (payload.has("native.ts") && !manifest.native) {
        manifest.native = "native.ts";
        warnings.push("native.ts was found and has been declared in the manifest");
    }

    const entrySource = payload.get(manifest.entry)?.toString("utf8") ?? "";
    if (!/\bdefinePlugin\s*\(/.test(entrySource)) {
        warnings.push(`${manifest.entry} does not appear to call definePlugin()`);
    }

    const integrity = {};
    for (const path of [...payload.keys()].sort()) {
        integrity[path] = sha256(payload.get(path));
    }

    const packedManifest = {
        ...manifest,
        files: [...payload.keys()].sort(),
        integrity
    };

    const outputPath = resolve(output ?? `${manifest.id}-${manifest.version}${PACKAGE_EXTENSION}`);
    await ensureDir(dirname(outputPath));

    const zip = createZip([
        { name: "plugin.json", data: Buffer.from(`${JSON.stringify(packedManifest, null, 4)}\n`) },
        ...[...payload.entries()].map(([name, data]) => ({ name, data }))
    ], { date: options.date });

    await writeFile(outputPath, zip);
    return {
        output: outputPath,
        manifest: packedManifest,
        warnings,
        size: zip.length,
        fileCount: payload.size + 1
    };
}

function parseManifestFile(files) {
    if (!files.has("plugin.json")) {
        throw new Error("Package is missing plugin.json at its root");
    }
    let text = files.get("plugin.json").toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`plugin.json is not valid JSON: ${error.message}`);
    }
}

/**
 * Load and validate a .dcplugin from disk or memory.
 * @returns {Promise<{path?: string, manifest: any, files: Map<string, Buffer>, archiveSize: number, summary: any, errors: string[], warnings: string[]}>}
 */
export async function loadPackage(source, options = {}) {
    const buffer = Buffer.isBuffer(source) ? source : await readFile(source);
    const maxSize = options.maxSize ?? 128 * 1024 * 1024;
    if (buffer.length > maxSize) {
        throw new Error(`Package is larger than ${maxSize} bytes`);
    }

    const zip = readZip(buffer, {
        maxEntries: options.maxEntries ?? 512,
        maxFileSize: options.maxFileSize ?? 32 * 1024 * 1024,
        maxTotalSize: maxSize
    });

    const rawManifest = parseManifestFile(zip.files);
    const { manifest, errors, warnings } = validateManifest(rawManifest);
    if (!manifest) {
        throw new Error(errors.join("; "));
    }

    const integrity = verifyIntegrity(manifest, zip.files);
    errors.push(...integrity.errors);
    warnings.push(...integrity.warnings);

    if (options.requireIntegrity && !manifest.integrity) {
        errors.push("Package has no integrity map; use --allow-unverified to install it anyway");
    }

    const archiveSize = buffer.length;
    const summary = summarizePackage(manifest, zip.files, archiveSize);

    return {
        path: Buffer.isBuffer(source) ? undefined : resolve(source),
        manifest,
        files: zip.files,
        archiveSize,
        summary,
        errors,
        warnings
    };
}

export function assertValidPackage(pkg) {
    if (pkg.errors.length > 0) {
        throw new Error(`Invalid package:\n- ${pkg.errors.join("\n- ")}`);
    }
    return pkg;
}

/** Extract payload files (everything except plugin.json) into a directory. */
export async function extractPayload(pkg, destination) {
    await ensureDir(destination);
    const written = [];
    for (const [path, data] of pkg.files) {
        if (path === "plugin.json") continue;
        assertSafeRelativePath(path, "Package file");
        const target = join(destination, path);
        await ensureDir(dirname(target));
        await writeFile(target, data);
        written.push(path);
    }
    return written;
}

export async function packageSha256(path) {
    return sha256(await readFile(path));
}

export function defaultPackageName(manifest) {
    return `${manifest.id}-${manifest.version}${PACKAGE_EXTENSION}`;
}

export async function describePackageFile(path) {
    const info = await stat(path);
    return { name: basename(path), size: info.size };
}
