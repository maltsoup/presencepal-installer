/**
 * Minimal asar writer for Discord's app.asar loader stub.
 *
 * An asar archive starts with a Chromium Pickle containing one JSON string:
 *
 *   UInt32LE 4                  size of the outer size field
 *   UInt32LE headerLength       length of the header pickle, including its
 *                               own 4 byte payload-size field
 *   UInt32LE headerPayloadSize  headerLength - 4
 *   UInt32LE jsonLength         JSON byte length, before padding
 *   ...      JSON header, padded with zero bytes to a 4 byte boundary
 *   ...      concatenated file contents
 *
 * The stub only needs two tiny files, so we do not need a full asar packer.
 */

const PACKAGE_JSON = JSON.stringify({
    name: "discord",
    main: "index.js"
});

function align4(value) {
    return (value + 3) & ~3;
}

/**
 * Build an app.asar stub whose index.js requires `requirePath`.
 * @param {string} requirePath absolute path to the mod patcher or asar
 * @returns {Buffer}
 */
export function createAsarStub(requirePath) {
    if (typeof requirePath !== "string" || requirePath.length === 0) {
        throw new Error("createAsarStub needs an absolute require path");
    }
    // JSON.stringify escapes Windows backslashes for the require() call.
    const indexSource = `require(${JSON.stringify(requirePath)})`;
    const index = Buffer.from(indexSource, "utf8");
    const packageJson = Buffer.from(PACKAGE_JSON, "utf8");

    const json = Buffer.from(JSON.stringify({
        files: {
            "index.js": {
                size: index.length,
                offset: "0"
            },
            "package.json": {
                size: packageJson.length,
                offset: String(index.length)
            }
        }
    }), "utf8");

    const aligned = align4(json.length);
    const headerPayloadSize = aligned + 4;
    const headerLength = headerPayloadSize + 4;

    const prefix = Buffer.alloc(16 + aligned);
    prefix.writeUInt32LE(4, 0);
    prefix.writeUInt32LE(headerLength, 4);
    prefix.writeUInt32LE(headerPayloadSize, 8);
    prefix.writeUInt32LE(json.length, 12);
    json.copy(prefix, 16);

    return Buffer.concat([prefix, index, packageJson]);
}

/**
 * Read the JSON header from an asar buffer. Returns null when the buffer is
 * not a plausible asar archive.
 */
export function readAsarHeader(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
    if (buffer.readUInt32LE(0) !== 4) return null;
    const headerLength = buffer.readUInt32LE(4);
    const jsonLength = buffer.readUInt32LE(12);
    if (headerLength < 12 || 8 + headerLength > buffer.length) return null;
    if (jsonLength < 2 || 16 + jsonLength > 8 + headerLength) return null;
    try {
        const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString("utf8"));
        if (!header || typeof header !== "object" || !header.files) return null;
        return header;
    } catch {
        return null;
    }
}

export function asarRequiresTarget(buffer, target) {
    if (!Buffer.isBuffer(buffer) || !target) return false;
    if (typeof target !== "string" || target.length === 0) return false;
    return buffer.includes(Buffer.from(JSON.stringify(target), "utf8"))
        || buffer.includes(Buffer.from(target, "utf8"));
}
