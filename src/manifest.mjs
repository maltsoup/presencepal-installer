import { assertSafeRelativePath, satisfiesVersion, sha256 } from "./util.mjs";

export const SUPPORTED_HOSTS = ["vencord", "equicord", "testcord", "mallcord"];

export const HOST_LABELS = {
    vencord: "Vencord",
    equicord: "Equicord",
    testcord: "TestCord",
    mallcord: "MallCord"
};

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PLUGIN_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HASH_RE = /^[a-f0-9]{64}$/;

const KNOWN_PERMISSIONS = new Set([
    "discord-api",
    "settings",
    "storage",
    "native",
    "network",
    "filesystem",
    "clipboard",
    "notifications",
    "theme"
]);

export const PERMISSION_LABELS = {
    "discord-api": "Read and change Discord client state",
    settings: "Add settings to the plugin page",
    storage: "Store data in Discord's DataStore",
    native: "Run code in Discord's main process",
    network: "Make network requests",
    filesystem: "Read or write local files",
    clipboard: "Read or write the clipboard",
    notifications: "Show notifications",
    theme: "Inject CSS into the client"
};

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value, field, errors, { max = 2000 } = {}) {
    if (value === undefined) return;
    if (typeof value !== "string" || value.trim().length === 0) {
        errors.push(`${field} must be a non-empty string`);
    } else if (value.length > max) {
        errors.push(`${field} is longer than ${max} characters`);
    }
}

/**
 * Validate a raw plugin.json object.
 * @param {unknown} raw
 * @returns {{manifest: any, errors: string[], warnings: string[]}}
 */
export function validateManifest(raw) {
    const errors = [];
    const warnings = [];

    if (!isPlainObject(raw)) {
        return { manifest: null, errors: ["plugin.json must contain a JSON object"], warnings };
    }

    if (raw.schema !== 1) errors.push("schema must be 1");
    if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
        errors.push("id must be 2-64 characters of lowercase letters, digits, '.', '_' or '-'");
    }
    optionalString(raw.name, "name", errors, { max: 80 });
    if (typeof raw.pluginName !== "string" || !PLUGIN_NAME_RE.test(raw.pluginName)) {
        errors.push("pluginName must start with a letter and contain only letters, digits or underscores");
    }
    if (typeof raw.version !== "string" || !VERSION_RE.test(raw.version)) {
        errors.push("version must look like 1.2.3");
    }
    optionalString(raw.description, "description", errors);
    optionalString(raw.author, "author", errors);
    optionalString(raw.license, "license", errors);
    optionalString(raw.homepage, "homepage", errors);

    const entry = raw.entry ?? "index.tsx";
    if (entry !== "index.tsx" && entry !== "index.ts") {
        errors.push("entry must be index.tsx or index.ts so the mod's plugin loader can find it");
    }

    for (const field of ["styles", "native"]) {
        const value = raw[field];
        if (value === undefined) continue;
        if (typeof value !== "string" || value.length === 0) {
            errors.push(`${field} must be a relative file path`);
        } else if (!value.endsWith(field === "styles" ? ".css" : ".ts")) {
            errors.push(`${field} has the wrong file extension`);
        } else {
            try {
                assertSafeRelativePath(value, field);
            } catch (error) {
                errors.push(error.message);
            }
        }
    }

    if (raw.compatibility !== undefined) {
        if (!isPlainObject(raw.compatibility)) {
            errors.push("compatibility must be an object keyed by host");
        } else {
            for (const [host, range] of Object.entries(raw.compatibility)) {
                if (!SUPPORTED_HOSTS.includes(host)) {
                    warnings.push(`compatibility mentions an unknown host: ${host}`);
                }
                if (typeof range !== "string") {
                    errors.push(`compatibility.${host} must be a version range string`);
                }
            }
        }
    }

    if (raw.permissions !== undefined) {
        if (!Array.isArray(raw.permissions) || raw.permissions.some(p => typeof p !== "string")) {
            errors.push("permissions must be an array of strings");
        } else {
            for (const permission of raw.permissions) {
                if (!KNOWN_PERMISSIONS.has(permission)) {
                    warnings.push(`unknown permission: ${permission}`);
                }
            }
        }
    }

    if (raw.integrity !== undefined) {
        if (!isPlainObject(raw.integrity)) {
            errors.push("integrity must be an object of path -> sha256");
        } else {
            for (const [path, hash] of Object.entries(raw.integrity)) {
                if (typeof hash !== "string" || !HASH_RE.test(hash)) {
                    errors.push(`integrity.${path} is not a sha256 hash`);
                }
            }
        }
    }

    if (raw.files !== undefined && (!Array.isArray(raw.files) || raw.files.some(f => typeof f !== "string"))) {
        errors.push("files must be an array of relative paths");
    }

    const manifest = {
        ...raw,
        entry,
        permissions: Array.isArray(raw.permissions) ? [...new Set(raw.permissions)] : []
    };

    return { manifest, errors, warnings };
}

/**
 * Verify the payload against the manifest's integrity map.
 * When an integrity map is present it must describe every payload file and
 * nothing else, otherwise a file could be smuggled into the archive.
 */
export function verifyIntegrity(manifest, files) {
    const errors = [];
    const warnings = [];
    const integrity = manifest.integrity;

    if (manifest.entry && !files.has(manifest.entry)) {
        errors.push(`entry file is missing: ${manifest.entry}`);
    }
    if (manifest.styles && !files.has(manifest.styles)) {
        errors.push(`styles file is missing: ${manifest.styles}`);
    }
    if (manifest.native && !files.has(manifest.native)) {
        errors.push(`native file is missing: ${manifest.native}`);
    }

    if (files.has("native.ts") && !manifest.native) {
        warnings.push("native.ts is present but not declared in the manifest");
    }

    if (!integrity) {
        warnings.push("Package has no integrity map; it was not created by `dcplugin pack`");
        return { errors, warnings };
    }

    const payload = new Set([...files.keys()].filter(path => path !== "plugin.json"));
    for (const [path, expected] of Object.entries(integrity)) {
        const data = files.get(path);
        if (!data) {
            errors.push(`integrity lists a file that is not in the archive: ${path}`);
            continue;
        }
        if (sha256(data) !== expected) {
            errors.push(`integrity check failed for ${path}`);
        }
        payload.delete(path);
    }
    for (const extra of payload) {
        errors.push(`file is not covered by the integrity map: ${extra}`);
    }

    return { errors, warnings };
}

export function hostCompatibility(manifest, hostId, hostVersion) {
    const range = manifest.compatibility?.[hostId];
    if (!range) {
        return {
            supported: true,
            reason: manifest.compatibility ? `not explicitly listed for ${HOST_LABELS[hostId] ?? hostId}` : "no compatibility range declared"
        };
    }
    if (hostVersion && !satisfiesVersion(hostVersion, range)) {
        return { supported: false, reason: `requires ${HOST_LABELS[hostId] ?? hostId} ${range}, found ${hostVersion}` };
    }
    return { supported: true, reason: `supports ${HOST_LABELS[hostId] ?? hostId} ${range}` };
}

export function summarizePackage(manifest, files, archiveSize) {
    return {
        schema: manifest.schema,
        id: manifest.id,
        name: manifest.name,
        pluginName: manifest.pluginName,
        version: manifest.version,
        author: manifest.author ?? "unknown",
        description: manifest.description ?? "",
        license: manifest.license ?? "unspecified",
        homepage: manifest.homepage,
        entry: manifest.entry,
        styles: manifest.styles,
        native: manifest.native,
        permissions: manifest.permissions ?? [],
        compatibility: manifest.compatibility ?? {},
        files: [...files.keys()].sort(),
        fileCount: files.size,
        archiveSize,
        hasNative: Boolean(manifest.native || files.has("native.ts")),
        hasIntegrity: Boolean(manifest.integrity)
    };
}
