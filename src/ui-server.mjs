import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import {
    detectHosts,
    findDiscordResources,
    isDiscordRunning
} from "./hosts.mjs";
import { loadPackage } from "./package.mjs";
import { installPackage, removePackage, repairHost } from "./builder.mjs";
import { loadConfig, loadState } from "./state.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(HERE, "..", "ui");
const MAX_UPLOAD = 128 * 1024 * 1024;

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8"
};

const staticCache = new Map();

function securityHeaders(res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, status, value) {
    securityHeaders(res);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
}

function sendError(res, status, message) {
    sendJson(res, status, { error: message });
}

async function serveStatic(res, pathname) {
    const name = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (name.includes("..") || name.includes("\\")) {
        sendError(res, 400, "Bad path");
        return;
    }
    const file = join(UI_DIR, name);
    let data = staticCache.get(file);
    if (!data) {
        try {
            data = await readFile(file);
            staticCache.set(file, data);
        } catch {
            sendError(res, 404, "Not found");
            return;
        }
    }
    securityHeaders(res);
    res.setHeader("Content-Type", MIME[name.slice(name.lastIndexOf("."))] ?? "application/octet-stream");
    if (name === "index.html") {
        res.setHeader(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'"
        );
    }
    res.writeHead(200);
    res.end(data);
}

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", chunk => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error(`Request body is larger than ${limit} bytes`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

function publicPackage(pkg) {
    return {
        summary: pkg.summary,
        errors: pkg.errors,
        warnings: pkg.warnings
    };
}

function openBrowser(url) {
    let command;
    let args;
    if (process.platform === "win32") {
        command = "cmd";
        args = ["/c", "start", "", url];
    } else if (process.platform === "darwin") {
        command = "open";
        args = [url];
    } else {
        command = "xdg-open";
        args = [url];
    }
    try {
        const child = spawn(command, args, { detached: true, stdio: "ignore" });
        child.on("error", () => {});
        child.unref();
    } catch {
        // The URL is printed by the CLI if opening fails.
    }
}

function textLines(value) {
    return String(value).split(/\r?\n/).filter(line => line.length > 0);
}

export async function startUiServer(options = {}) {
    const token = randomBytes(24).toString("hex");
    const tempDir = await mkdtemp(join(tmpdir(), "dcplugin-ui-"));
    const uploads = new Map();
    const jobs = new Map();
    let activeJob = null;
    let closed = false;

    const makeJob = (kind, label) => {
        const id = randomBytes(8).toString("hex");
        const job = {
            id,
            kind,
            label,
            status: "running",
            lines: [],
            result: null,
            error: null,
            done: false,
            listeners: new Set(),
            startedAt: new Date().toISOString()
        };
        jobs.set(id, job);
        activeJob = job;
        return job;
    };

    const pushLine = (job, line) => {
        const text = String(line);
        for (const piece of textLines(text)) {
            job.lines.push(piece);
            if (job.lines.length > 2000) job.lines.shift();
            for (const listener of job.listeners) {
                listener.write(`event: log\ndata: ${JSON.stringify(piece)}\n\n`);
            }
        }
    };

    const finishJob = (job, status, { result = null, error = null } = {}) => {
        job.status = status;
        job.result = result;
        job.error = error;
        job.done = true;
        if (activeJob === job) activeJob = null;
        for (const listener of job.listeners) {
            listener.write(`event: done\ndata: ${JSON.stringify({
                status,
                result,
                error
            })}\n\n`);
            listener.end();
        }
        job.listeners.clear();
    };

    const runJob = (job, task) => {
        task()
            .then(result => finishJob(job, "success", { result }))
            .catch(error => {
                pushLine(job, `Error: ${error.message}`);
                finishJob(job, "failed", { error: error.message });
            });
    };

    const auth = req => {
        const url = new URL(req.url, "http://127.0.0.1");
        const header = req.headers["x-dcplugin-token"];
        return header === token || url.searchParams.get("t") === token;
    };

    const registerUpload = async (name, buffer) => {
        const safeName = basename(name || "package.dcplugin").replace(/[^\w.\- ]+/g, "_").slice(0, 96) || "package.dcplugin";
        const path = join(tempDir, `${randomBytes(8).toString("hex")}-${safeName}`);
        await writeFile(path, buffer);
        const pkg = await loadPackage(path);
        const id = randomBytes(8).toString("hex");
        uploads.set(id, {
            id,
            name: safeName,
            path,
            size: buffer.length,
            pkg,
            inUse: false,
            createdAt: Date.now()
        });
        return { id, pkg };
    };

    let openUploadId = null;
    let openFileError = null;
    let preloadedPackage = null;
    if (options.openFile) {
        try {
            const pkg = await loadPackage(options.openFile);
            const id = randomBytes(8).toString("hex");
            uploads.set(id, {
                id,
                name: basename(options.openFile),
                path: options.openFile,
                size: pkg.archiveSize,
                pkg,
                inUse: false,
                external: true,
                createdAt: Date.now()
            });
            openUploadId = id;
            preloadedPackage = publicPackage(pkg);
        } catch (error) {
            openFileError = error.message;
        }
    }

    const bootstrap = async () => {
        const config = await loadConfig();
        const [hosts, state, discord, discordInstall] = await Promise.all([
            detectHosts(config.sources),
            loadState(),
            isDiscordRunning(),
            findDiscordResources()
        ]);
        return {
            version: "0.1.0",
            platform: process.platform,
            arch: process.arch,
            node: process.versions.node,
            hosts,
            state,
            config: { sources: config.sources },
            discord,
            discordInstall,
            openUploadId,
            openPackage: preloadedPackage,
            openFileError
        };
    };

    const handler = async (req, res) => {
        try {
            const url = new URL(req.url, "http://127.0.0.1");
            const pathname = url.pathname;

            if (pathname === "/" || pathname === "/index.html" || pathname === "/app.js" || pathname === "/styles.css" || pathname === "/favicon.svg") {
                await serveStatic(res, pathname);
                return;
            }

            if (!pathname.startsWith("/api/")) {
                sendError(res, 404, "Not found");
                return;
            }

            if (!auth(req)) {
                sendError(res, 403, "Invalid installer token. Reopen the URL printed by dcplugin.");
                return;
            }

            if (pathname === "/api/bootstrap" && req.method === "GET") {
                sendJson(res, 200, await bootstrap());
                return;
            }

            if (pathname === "/api/upload" && req.method === "POST") {
                const buffer = await readBody(req, MAX_UPLOAD);
                if (buffer.length === 0) {
                    sendError(res, 400, "The uploaded file is empty");
                    return;
                }
                const name = url.searchParams.get("name") || "package.dcplugin";
                const { id, pkg } = await registerUpload(name, buffer);
                sendJson(res, 200, { uploadId: id, ...publicPackage(pkg) });
                return;
            }

            const uploadMatch = /^\/api\/uploads\/([a-f0-9]+)$/.exec(pathname);
            if (uploadMatch && req.method === "GET") {
                const upload = uploads.get(uploadMatch[1]);
                if (!upload) {
                    sendError(res, 404, "That upload has expired");
                    return;
                }
                sendJson(res, 200, { uploadId: upload.id, name: upload.name, ...publicPackage(upload.pkg) });
                return;
            }

            if (pathname === "/api/install" && req.method === "POST") {
                if (activeJob) {
                    sendError(res, 409, "Another build is already running. Wait for it to finish.");
                    return;
                }
                const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
                const upload = uploads.get(body.uploadId);
                if (!upload) {
                    sendError(res, 404, "Upload not found. Drop the file again.");
                    return;
                }
                const host = body.host;
                if (!host) {
                    sendError(res, 400, "Choose a host");
                    return;
                }
                const pkg = upload.pkg;
                if (pkg.errors.length > 0) {
                    sendError(res, 400, pkg.errors.join("; "));
                    return;
                }
                if ((pkg.summary.hasNative || pkg.manifest.native) && !body.allowNative) {
                    sendError(res, 400, "This package contains native code. Tick the native-code box after reviewing it.");
                    return;
                }
                if (!pkg.manifest.integrity && !body.allowUnverified) {
                    sendError(res, 400, "This package has no integrity map. Tick the unverified box only if you trust its source.");
                    return;
                }

                upload.inUse = true;
                const job = makeJob("install", `Install ${pkg.manifest.name} into ${host}`);
                runJob(job, async () => {
                    pushLine(job, `Installing ${pkg.manifest.name} ${pkg.manifest.version}…`);
                    const result = await installPackage(pkg, {
                        hostId: host,
                        sourceDir: body.sourceDir || undefined,
                        allowNative: Boolean(body.allowNative),
                        allowUnverified: Boolean(body.allowUnverified),
                        force: Boolean(body.force),
                        archivePath: upload.path,
                        onLog: line => pushLine(job, line)
                    });
                    upload.inUse = false;
                    pushLine(job, "Done.");
                    return {
                        kind: "install",
                        host,
                        package: {
                            id: pkg.manifest.id,
                            name: pkg.manifest.name,
                            version: pkg.manifest.version
                        },
                        deployed: result.deployed,
                        patcher: result.deployment?.patcher ?? null
                    };
                });
                sendJson(res, 200, { jobId: job.id });
                return;
            }

            if (pathname === "/api/remove" && req.method === "POST") {
                if (activeJob) {
                    sendError(res, 409, "Another build is already running. Wait for it to finish.");
                    return;
                }
                const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
                if (!body.id || !body.host) {
                    sendError(res, 400, "id and host are required");
                    return;
                }
                const job = makeJob("remove", `Remove ${body.id} from ${body.host}`);
                runJob(job, async () => {
                    const result = await removePackage({
                        hostId: body.host,
                        id: body.id,
                        force: Boolean(body.force),
                        onLog: line => pushLine(job, line)
                    });
                    pushLine(job, "Done.");
                    return { kind: "remove", ...result };
                });
                sendJson(res, 200, { jobId: job.id });
                return;
            }

            if (pathname === "/api/repair" && req.method === "POST") {
                if (activeJob) {
                    sendError(res, 409, "Another build is already running. Wait for it to finish.");
                    return;
                }
                const body = JSON.parse((await readBody(req, 1024 * 1024)).toString("utf8") || "{}");
                if (!body.host) {
                    sendError(res, 400, "host is required");
                    return;
                }
                const job = makeJob("repair", `Repair ${body.host}`);
                runJob(job, async () => {
                    const result = await repairHost({
                        hostId: body.host,
                        force: Boolean(body.force),
                        onLog: line => pushLine(job, line)
                    });
                    pushLine(job, "Done.");
                    return { kind: "repair", ...result };
                });
                sendJson(res, 200, { jobId: job.id });
                return;
            }

            const jobMatch = /^\/api\/jobs\/([a-f0-9]+)$/.exec(pathname);
            if (jobMatch && req.method === "GET") {
                const job = jobs.get(jobMatch[1]);
                if (!job) {
                    sendError(res, 404, "Job not found");
                    return;
                }
                req.socket.setTimeout(0);
                res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-store",
                    Connection: "keep-alive",
                    "X-Accel-Buffering": "no"
                });
                res.write(": connected\n\n");
                for (const line of job.lines) {
                    res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
                }
                if (job.done) {
                    res.write(`event: done\ndata: ${JSON.stringify({
                        status: job.status,
                        result: job.result,
                        error: job.error
                    })}\n\n`);
                    res.end();
                    return;
                }
                job.listeners.add(res);
                const interval = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
                req.on("close", () => {
                    clearInterval(interval);
                    job.listeners.delete(res);
                });
                return;
            }

            if (pathname === "/api/shutdown" && req.method === "POST") {
                sendJson(res, 200, { ok: true });
                close();
                return;
            }

            sendError(res, 404, "Not found");
        } catch (error) {
            if (!res.headersSent) {
                sendError(res, 500, error.message);
            } else {
                res.end();
            }
        }
    };

    const server = createServer(handler);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    const url = `http://127.0.0.1:${address.port}/?t=${token}`;

    if (options.openBrowser !== false) openBrowser(url);

    const close = () => {
        if (closed) return;
        closed = true;
        server.closeAllConnections?.();
        server.close();
        rm(tempDir, { recursive: true, force: true }).catch(() => {});
    };

    process.once("SIGINT", () => {
        close();
        process.exit(0);
    });
    process.once("SIGTERM", () => {
        close();
        process.exit(0);
    });

    return {
        url,
        port: address.port,
        token,
        close,
        server
    };
}
