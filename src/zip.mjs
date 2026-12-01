import { deflateRawSync, inflateRawSync } from "node:zlib";
import { assertSafeRelativePath } from "./util.mjs";

const LOCAL_FILE = 0x04034b50;
const CENTRAL_FILE = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

export function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
    const year = Math.max(1980, date.getFullYear());
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
}

/**
 * Create a plain ZIP archive. No ZIP64, no encryption, no symlinks.
 * @param {{name: string, data: Buffer, compress?: boolean, mode?: number}[]} entries
 * @param {{date?: Date}} [options]
 */
export function createZip(entries, options = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error("Cannot create an empty archive");
    }
    if (entries.length > 0xffff) {
        throw new Error("Too many files for a non-ZIP64 archive");
    }

    const { time, date } = dosDateTime(options.date ?? new Date());
    const names = new Set();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
        assertSafeRelativePath(entry.name, "Archive path");
        const foldedName = entry.name.toLowerCase();
        if (names.has(foldedName)) {
            throw new Error(`Duplicate archive path: ${entry.name}`);
        }
        names.add(foldedName);

        const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
        if (data.length > 0xffffffff) throw new Error(`File is too large: ${entry.name}`);
        const name = Buffer.from(entry.name, "utf8");
        if (name.length > 0xffff) throw new Error(`File name is too long: ${entry.name}`);

        const crc = crc32(data);
        let method = 8;
        let compressed = deflateRawSync(data, { level: 9 });
        if (entry.compress === false || compressed.length >= data.length) {
            method = 0;
            compressed = data;
        }
        if (compressed.length > 0xffffffff) throw new Error(`File is too large: ${entry.name}`);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(LOCAL_FILE, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // UTF-8 names
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);

        localParts.push(local, name, compressed);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(CENTRAL_FILE, 0);
        central.writeUInt16LE(0x031e, 4); // made by Unix, ZIP 3.0 (preserves modes)
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(date, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30); // extra
        central.writeUInt16LE(0, 32); // comment
        central.writeUInt16LE(0, 34); // disk
        central.writeUInt16LE(0, 36); // internal attributes
        const mode = entry.mode ?? 0o100644;
        central.writeUInt32LE((((mode & 0xffff) << 16) >>> 0), 38); // external attributes
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, name);

        offset += local.length + name.length + compressed.length;
    }

    const central = Buffer.concat(centralParts);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_OF_CENTRAL, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, central, end]);
}

/**
 * Read a ZIP archive into memory.
 * @param {Buffer} buffer
 * @param {{maxEntries?: number, maxFileSize?: number, maxTotalSize?: number}} [limits]
 * @returns {{files: Map<string, Buffer>, compressedSize: number, uncompressedSize: number}}
 */
export function readZip(buffer, limits = {}) {
    if (!Buffer.isBuffer(buffer)) {
        throw new Error("Archive is not a buffer");
    }
    const maxEntries = limits.maxEntries ?? 512;
    const maxFileSize = limits.maxFileSize ?? 32 * 1024 * 1024;
    const maxTotalSize = limits.maxTotalSize ?? 128 * 1024 * 1024;

    if (buffer.length < 22) throw new Error("File is too small to be a ZIP archive");

    let eocd = -1;
    const lowest = Math.max(0, buffer.length - 22 - 0xffff);
    for (let i = buffer.length - 22; i >= lowest; i--) {
        if (buffer.readUInt32LE(i) === END_OF_CENTRAL) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error("Not a ZIP archive (end of central directory not found)");

    const disk = buffer.readUInt16LE(eocd + 4);
    const centralDisk = buffer.readUInt16LE(eocd + 6);
    const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
    const entryCount = buffer.readUInt16LE(eocd + 10);
    const centralSize = buffer.readUInt32LE(eocd + 12);
    const centralOffset = buffer.readUInt32LE(eocd + 16);

    if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
        throw new Error("Multi-disk ZIP archives are not supported");
    }
    if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
        throw new Error("ZIP64 archives are not supported");
    }
    if (entryCount === 0) throw new Error("Archive is empty");
    if (entryCount > maxEntries) throw new Error(`Archive contains too many files (${entryCount})`);
    if (centralOffset + centralSize > buffer.length) throw new Error("ZIP central directory is corrupt");

    const files = new Map();
    const seen = new Set();
    let total = 0;
    let compressedTotal = 0;
    let pointer = centralOffset;

    for (let index = 0; index < entryCount; index++) {
        if (pointer + 46 > buffer.length) throw new Error("ZIP central directory is truncated");
        if (buffer.readUInt32LE(pointer) !== CENTRAL_FILE) {
            throw new Error("ZIP central directory entry is corrupt");
        }

        const flags = buffer.readUInt16LE(pointer + 8);
        const method = buffer.readUInt16LE(pointer + 10);
        const crc = buffer.readUInt32LE(pointer + 16);
        const compressedSize = buffer.readUInt32LE(pointer + 20);
        const uncompressedSize = buffer.readUInt32LE(pointer + 24);
        const nameLength = buffer.readUInt16LE(pointer + 28);
        const extraLength = buffer.readUInt16LE(pointer + 30);
        const commentLength = buffer.readUInt16LE(pointer + 32);
        const externalAttributes = buffer.readUInt32LE(pointer + 38);
        const localOffset = buffer.readUInt32LE(pointer + 42);

        if (flags & 0x0001) throw new Error("Encrypted ZIP entries are not supported");
        if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
            throw new Error("ZIP64 entries are not supported");
        }

        const nameStart = pointer + 46;
        const nameEnd = nameStart + nameLength;
        if (nameEnd > buffer.length) throw new Error("ZIP entry name is truncated");
        const rawName = buffer.subarray(nameStart, nameEnd).toString("utf8");

        pointer = nameEnd + extraLength + commentLength;
        if (pointer > centralOffset + centralSize) throw new Error("ZIP central directory overruns its size");

        // Directory entries are not payload files.
        if (rawName.endsWith("/")) continue;

        let name = rawName;
        if (name.startsWith("./")) name = name.slice(2);
        assertSafeRelativePath(name, "ZIP entry path");

        const mode = (externalAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) {
            throw new Error(`Symlinks are not allowed in packages: ${name}`);
        }

        const folded = name.toLowerCase();
        if (seen.has(folded)) throw new Error(`Duplicate ZIP entry: ${name}`);
        seen.add(folded);

        if (uncompressedSize > maxFileSize) {
            throw new Error(`File is too large: ${name} (${uncompressedSize} bytes)`);
        }
        total += uncompressedSize;
        compressedTotal += compressedSize;
        if (total > maxTotalSize) {
            throw new Error(`Archive expands to more than ${maxTotalSize} bytes`);
        }

        if (localOffset + 30 > buffer.length) throw new Error(`ZIP entry is truncated: ${name}`);
        if (buffer.readUInt32LE(localOffset) !== LOCAL_FILE) {
            throw new Error(`ZIP local header is corrupt: ${name}`);
        }
        const localNameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        if (dataStart + compressedSize > buffer.length) {
            throw new Error(`ZIP entry data is truncated: ${name}`);
        }

        const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
        let data;
        if (method === 0) {
            data = Buffer.from(compressed);
        } else if (method === 8) {
            try {
                data = uncompressedSize === 0
                    ? Buffer.alloc(0)
                    : inflateRawSync(compressed, { maxOutputLength: uncompressedSize });
            } catch (error) {
                throw new Error(`Could not decompress ${name}: ${error.message}`);
            }
        } else {
            throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
        }

        if (data.length !== uncompressedSize) {
            throw new Error(`ZIP entry has the wrong size: ${name}`);
        }
        if (crc32(data) !== crc) {
            throw new Error(`ZIP entry failed its CRC check: ${name}`);
        }

        files.set(name, data);
    }

    if (files.size === 0) throw new Error("Archive contains no files");

    return { files, compressedSize: compressedTotal, uncompressedSize: total };
}
