(() => {
    "use strict";

    const $ = id => document.getElementById(id);
    const token = new URL(location.href).searchParams.get("t");
    const HOST_ORDER = ["vencord", "equicord", "testcord", "mallcord"];
    const HOST_LABELS = {
        vencord: "Vencord",
        equicord: "Equicord",
        testcord: "TestCord",
        mallcord: "MallCord"
    };
    const PERMISSIONS = {
        "discord-api": "Discord client state",
        settings: "Plugin settings",
        storage: "Local DataStore",
        native: "Main-process code",
        network: "Network access",
        filesystem: "Local files",
        clipboard: "Clipboard",
        notifications: "Notifications",
        theme: "Client CSS"
    };

    const state = {
        boot: null,
        selectedHost: null,
        pkg: null,
        uploadId: null,
        jobActive: false,
        eventSource: null
    };

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function formatBytes(bytes) {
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

    function toast(message, kind = "") {
        const node = $("toast");
        node.textContent = message;
        node.className = `toast ${kind}`.trim();
        clearTimeout(toast.timer);
        toast.timer = setTimeout(() => node.classList.add("hidden"), 5200);
    }

    async function api(path, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set("X-Dcplugin-Token", token);
        let body = options.body;
        const isRaw = body instanceof Blob || body instanceof FormData || typeof body === "string" || body === undefined;
        if (body !== undefined && !isRaw) {
            headers.set("Content-Type", "application/json");
            body = JSON.stringify(body);
        }
        const response = await fetch(path, { ...options, headers, body });
        const text = await response.text();
        let data = {};
        try {
            data = text ? JSON.parse(text) : {};
        } catch {
            data = { error: text };
        }
        if (!response.ok) {
            throw new Error(data.error || `Request failed (${response.status})`);
        }
        return data;
    }

    function setTopStatus() {
        const top = $("topStatus");
        const pill = $("discordPill");
        const discord = state.boot?.discord;
        const install = state.boot?.discordInstall;
        if (!discord) return;
        if (!install) {
            top.className = "top-status bad";
            top.querySelector("span:last-child").textContent = "Discord was not found on this computer";
            pill.textContent = "No Discord";
            pill.className = "pill warn";
        } else if (discord.running) {
            top.className = "top-status warn";
            top.querySelector("span:last-child").textContent = "Discord is open — close it before installing";
            pill.textContent = "Discord running";
            pill.className = "pill warn";
        } else {
            top.className = "top-status";
            top.querySelector("span:last-child").textContent = "Local-only server · ready";
            pill.textContent = "Discord closed";
            pill.className = "pill ok";
        }
    }

    function renderHostStrip() {
        const strip = $("hostStrip");
        strip.replaceChildren();
        const hosts = state.boot?.hosts ?? [];
        const detected = hosts.filter(host => host.installed);
        if (detected.length === 0) {
            const chip = el(
                "span",
                "host-chip",
                state.boot?.discordInstall ? "Discord found — ready to install a mod" : "No supported mod detected"
            );
            strip.append(chip);
            return;
        }
        for (const host of detected) {
            const chip = el("span", "host-chip on");
            chip.append(el("span", "dot"));
            chip.append(el("span", "", host.label));
            strip.append(chip);
        }
    }

    function hostCompatibility(hostId) {
        if (!state.pkg) return { status: "none", text: "" };
        const compatibility = state.pkg.summary.compatibility ?? {};
        if (Object.keys(compatibility).length === 0) {
            return { status: "ok", text: "all mods" };
        }
        if (compatibility[hostId]) {
            return { status: "ok", text: compatibility[hostId] };
        }
        return { status: "maybe", text: "not listed" };
    }

    function renderHostChoices() {
        const container = $("hostChoices");
        container.replaceChildren();
        const hosts = state.boot?.hosts ?? [];
        if (hosts.length === 0) {
            container.append(el("div", "empty", "No supported mods were found."));
            return;
        }

        if (!state.selectedHost) {
            state.selectedHost = hosts.find(host => host.installed)?.id ?? hosts[0]?.id ?? null;
        }

        for (const host of hosts) {
            const label = el("label", `host-choice${state.selectedHost === host.id ? " selected" : ""}`);
            const input = el("input");
            input.type = "radio";
            input.name = "host";
            input.value = host.id;
            input.checked = state.selectedHost === host.id;
            input.addEventListener("change", () => {
                state.selectedHost = host.id;
                for (const node of container.querySelectorAll(".host-choice")) {
                    node.classList.remove("selected");
                }
                label.classList.add("selected");
                updateSourcePlaceholder();
                updateInstallButton();
            });
            label.append(input);
            label.append(el("span", "host-radio"));

            const info = el("div", "host-info");
            const name = el("div", "host-name");
            name.append(el("span", "", host.label));
            if (!host.installed) {
                name.append(el("span", "host-flag", "not installed"));
            } else if (!host.hasPatcher) {
                name.append(el("span", "host-flag warn", "needs repair"));
            }
            info.append(name);
            info.append(el("div", "host-sub", host.configDir || "no config directory"));
            label.append(info);

            if (state.pkg) {
                const compat = hostCompatibility(host.id);
                const flag = el("span", `host-flag ${compat.status === "ok" ? "ok" : "warn"}`, compat.text);
                label.append(flag);
            }

            container.append(label);
        }
        updateSourcePlaceholder();
    }

    function renderDiscordPath() {
        const node = $("discordPath");
        const install = state.boot?.discordInstall;
        if (!install) {
            node.className = "discord-path bad";
            node.textContent = "Discord was not found. Install Discord, then refresh this page.";
            return;
        }
        node.className = "discord-path";
        node.textContent = `${install.branch} · ${install.appAsar}`;
    }

    function updateSourcePlaceholder() {
        const input = $("sourceDir");
        if (!input || input.value) return;
        const host = state.boot?.hosts?.find(entry => entry.id === state.selectedHost);
        const configured = state.boot?.config?.sources?.[state.selectedHost];
        input.placeholder = configured || host?.source || "auto-detect";
    }

    function renderPackage() {
        const view = $("packageView");
        view.replaceChildren();
        const pkg = state.pkg;
        if (!pkg) {
            view.classList.add("hidden");
            $("dropzone").classList.remove("hidden");
            return;
        }

        const summary = pkg.summary;
        const top = el("div", "package-top");
        const title = el("div", "package-title");
        title.append(el("div", "package-icon", (summary.name || "?").slice(0, 1).toUpperCase()));
        const titleText = el("div");
        const heading = el("h3", "", summary.name);
        titleText.append(heading);
        const sub = el("div", "package-sub");
        sub.append(el("span", "version-badge", `v${summary.version}`));
        sub.append(el("span", "", summary.id));
        if (summary.author) sub.append(el("span", "", `by ${summary.author}`));
        titleText.append(sub);
        title.append(titleText);
        top.append(title);
        top.append(el("span", "pill", summary.license || "unspecified"));
        view.append(top);

        if (summary.description) {
            view.append(el("p", "package-desc", summary.description));
        }

        const badges = el("div", "badge-row");
        badges.append(el("span", "badge", `${summary.fileCount} files`));
        badges.append(el("span", "badge", formatBytes(summary.archiveSize)));
        badges.append(el("span", "badge", `folder: ${summary.pluginName}`));
        badges.append(el("span", `badge ${summary.hasIntegrity ? "ok" : "warn"}`, summary.hasIntegrity ? "integrity verified" : "no integrity map"));
        if (summary.hasNative) badges.append(el("span", "badge warn", "native code"));
        view.append(badges);

        const compatBlock = el("div", "section-block");
        compatBlock.append(el("div", "section-label", "Compatibility"));
        const compatList = el("div", "compat-list");
        const compatibility = summary.compatibility ?? {};
        const hosts = Object.keys(compatibility);
        if (hosts.length === 0) {
            compatList.append(el("span", "compat ok", "All supported mods"));
        } else {
            for (const hostId of HOST_ORDER) {
                if (!compatibility[hostId]) continue;
                const chip = el("span", "compat ok");
                chip.append(el("span", "dot"));
                chip.append(el("span", "", `${HOST_LABELS[hostId] ?? hostId} ${compatibility[hostId]}`));
                compatList.append(chip);
            }
            for (const hostId of hosts.filter(id => !HOST_ORDER.includes(id))) {
                const chip = el("span", "compat maybe");
                chip.append(el("span", "dot"));
                chip.append(el("span", "", `${hostId} ${compatibility[hostId]}`));
                compatList.append(chip);
            }
        }
        compatBlock.append(compatList);
        view.append(compatBlock);

        if (summary.permissions?.length) {
            const permBlock = el("div", "section-block");
            permBlock.append(el("div", "section-label", "Permissions"));
            const permList = el("div", "perm-list");
            for (const permission of summary.permissions) {
                const chip = el("span", "perm", PERMISSIONS[permission] ?? permission);
                chip.title = permission;
                permList.append(chip);
            }
            permBlock.append(permList);
            view.append(permBlock);
        }

        if (pkg.errors?.length) {
            const notice = el("div", "notice bad");
            const text = el("div");
            text.append(el("strong", "", "This package is not valid"));
            text.append(el("span", "", pkg.errors.join(" · ")));
            notice.append(text);
            view.append(notice);
        }
        for (const warning of pkg.warnings ?? []) {
            const notice = el("div", "notice warn");
            const text = el("div");
            text.append(el("strong", "", "Heads up"));
            text.append(el("span", "", warning));
            notice.append(text);
            view.append(notice);
        }
        if (summary.hasNative) {
            const notice = el("div", "notice warn");
            const text = el("div");
            text.append(el("strong", "", "Native code"));
            text.append(el("span", "", "This plugin runs code in Discord's main process. You must allow it below."));
            notice.append(text);
            view.append(notice);
        }

        const details = el("details", "file-details");
        details.append(el("summary", "", `Files inside the package (${summary.fileCount})`));
        const list = el("div", "file-list");
        for (const file of summary.files ?? []) {
            const row = el("div", "file-row");
            row.append(el("span", "", file));
            row.append(el("span", "", file === summary.entry ? "entry" : file === summary.styles ? "styles" : ""));
            list.append(row);
        }
        details.append(list);
        view.append(details);

        const actions = el("div", "package-actions");
        const reset = el("button", "ghost", "Choose another file");
        reset.type = "button";
        reset.addEventListener("click", resetPackage);
        actions.append(reset);
        actions.append(el("span", "pill", summary.entry));
        view.append(actions);

        $("dropzone").classList.add("hidden");
        view.classList.remove("hidden");

        $("nativeRow").classList.toggle("hidden", !summary.hasNative);
        $("allowNative").checked = false;
        $("unverifiedRow").classList.toggle("hidden", Boolean(summary.hasIntegrity));
        $("allowUnverified").checked = false;
        updateInstallButton();
        renderHostChoices();
    }

    function updateInstallButton() {
        const button = $("installBtn");
        if (!button) return;
        const pkg = state.pkg;
        const nativeOk = !pkg?.summary?.hasNative || $("allowNative").checked;
        const integrityOk = !pkg || pkg.summary?.hasIntegrity || $("allowUnverified").checked;
        const valid = Boolean(pkg) && pkg.errors.length === 0;
        const discordOk = Boolean(state.boot?.discordInstall);
        const running = Boolean(state.boot?.discord?.running);
        button.disabled = state.jobActive || !valid || !state.selectedHost || !nativeOk || !integrityOk || !discordOk || running;
        button.querySelector("span").textContent = state.jobActive ? "Building…" : "Rebuild & install";
        const hint = $("installHint");
        if (hint) {
            hint.textContent = running
                ? "Discord is open. Close it completely, then press Refresh."
                : "Discord must stay closed while the mod rebuilds.";
        }
    }

    function resetPackage() {
        state.pkg = null;
        state.uploadId = null;
        $("packageView").classList.add("hidden");
        $("dropzone").classList.remove("hidden");
        $("nativeRow").classList.add("hidden");
        $("unverifiedRow").classList.add("hidden");
        $("resultBanner").classList.add("hidden");
        updateInstallButton();
        renderHostChoices();
        $("fileInput").value = "";
    }

    async function uploadFile(file) {
        if (!file) return;
        if (file.size > 128 * 1024 * 1024) {
            toast("That file is larger than 128 MB.", "error");
            return;
        }
        const dropzone = $("dropzone");
        dropzone.classList.add("uploading");
        try {
            const data = await api(`/api/upload?name=${encodeURIComponent(file.name)}`, {
                method: "POST",
                headers: { "Content-Type": "application/octet-stream" },
                body: file
            });
            state.pkg = data;
            state.uploadId = data.uploadId;
            renderPackage();
            $("resultBanner").classList.add("hidden");
            toast(`${data.summary.name} loaded.`);
        } catch (error) {
            toast(error.message, "error");
        } finally {
            dropzone.classList.remove("uploading");
        }
    }

    function appendLog(line) {
        const log = $("jobLog");
        const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        log.textContent += `${log.textContent ? "\n" : ""}${line}`;
        if (nearBottom) log.scrollTop = log.scrollHeight;
    }

    function setJobStatus(status) {
        const node = $("jobStatus");
        node.className = `job-status ${status}`;
        node.textContent = status;
    }

    function showJob(label) {
        state.jobActive = true;
        $("jobView").classList.remove("hidden");
        $("jobLabel").textContent = label;
        $("jobLog").textContent = "";
        setJobStatus("running");
        $("resultBanner").classList.add("hidden");
        $("installedList").querySelectorAll("button").forEach(button => {
            button.disabled = true;
        });
        updateInstallButton();
    }

    function finishJob(status, result, error) {
        state.jobActive = false;
        setJobStatus(status);
        if (error) appendLog(`Error: ${error}`);

        const banner = $("resultBanner");
        banner.className = "banner";
        banner.classList.remove("hidden");
        if (status === "success") {
            banner.classList.add("success");
            if (result?.kind === "remove") {
                banner.textContent = "Removed. Close and reopen Discord to apply the change.";
            } else if (result?.kind === "repair") {
                banner.textContent = "Repair finished. Close and reopen Discord.";
            } else {
                banner.textContent = "Installed. Close and reopen Discord to load the new build.";
            }
            toast("Done. Restart Discord when you're ready.");
            loadBootstrap().catch(() => {});
        } else {
            banner.classList.add("error");
            banner.textContent = error || "The build failed. Read the log above for the exact error.";
            renderInstalled();
        }
        updateInstallButton();
    }

    function watchJob(jobId, label) {
        showJob(label);
        state.eventSource?.close();
        const source = new EventSource(`/api/jobs/${jobId}?t=${token}`);
        state.eventSource = source;
        source.addEventListener("log", event => {
            try {
                appendLog(JSON.parse(event.data));
            } catch {
                appendLog(event.data);
            }
        });
        source.addEventListener("done", event => {
            source.close();
            state.eventSource = null;
            try {
                const data = JSON.parse(event.data);
                finishJob(data.status, data.result, data.error);
            } catch {
                finishJob("failed", null, "The installer sent an unreadable result.");
            }
        });
        source.onerror = () => {
            if (state.eventSource === source && state.jobActive) {
                appendLog("Connection to the local installer was interrupted. It may still be running; refresh the page to check.");
            }
        };
    }

    async function startJob(endpoint, body, label) {
        if (state.jobActive) {
            toast("Another build is already running.", "error");
            return;
        }
        try {
            const data = await api(endpoint, { method: "POST", body });
            watchJob(data.jobId, label);
        } catch (error) {
            toast(error.message, "error");
        }
    }

    async function install() {
        if (!state.pkg || !state.selectedHost) return;
        const body = {
            uploadId: state.uploadId,
            host: state.selectedHost,
            allowNative: $("allowNative").checked,
            allowUnverified: $("allowUnverified").checked,
            sourceDir: $("sourceDir").value.trim() || undefined
        };
        await startJob("/api/install", body, `Installing ${state.pkg.summary.name}…`);
    }

    function renderInstalled() {
        const container = $("installedList");
        container.replaceChildren();
        const hosts = state.boot?.state?.hosts ?? {};
        let count = 0;
        for (const [hostId, host] of Object.entries(hosts)) {
            for (const pkg of Object.values(host.packages ?? {})) {
                count++;
                const card = el("div", "installed-card");
                const main = el("div", "installed-main");
                main.append(el("div", "installed-icon", (pkg.name || "?").slice(0, 1).toUpperCase()));
                const text = el("div");
                text.append(el("div", "installed-name", `${pkg.name} ${pkg.version}`));
                const sub = `${HOST_LABELS[hostId] ?? hostId} · folder ${pkg.pluginName}`;
                text.append(el("div", "installed-sub", sub));
                if (pkg.installedAt) {
                    text.append(el("div", "installed-sub", `installed ${new Date(pkg.installedAt).toLocaleString()}`));
                }
                main.append(text);
                card.append(main);

                const actions = el("div", "installed-actions");
                const running = Boolean(state.boot?.discord?.running);
                const repair = el("button", "ghost", "Repair");
                repair.type = "button";
                repair.disabled = state.jobActive || running;
                repair.title = running ? "Close Discord before repairing." : "";
                repair.addEventListener("click", () => {
                    startJob("/api/repair", { host: hostId }, `Repairing ${HOST_LABELS[hostId] ?? hostId}…`);
                });
                const remove = el("button", "ghost danger", "Remove");
                remove.type = "button";
                remove.disabled = state.jobActive || running;
                remove.title = running ? "Close Discord before removing." : "";
                remove.addEventListener("click", () => {
                    if (!confirm(`Remove ${pkg.name} from ${HOST_LABELS[hostId] ?? hostId}? The mod will be rebuilt.`)) return;
                    startJob("/api/remove", { host: hostId, id: pkg.id }, `Removing ${pkg.name}…`);
                });
                actions.append(repair, remove);
                card.append(actions);
                container.append(card);
            }
        }
        if (count === 0) {
            container.append(el("div", "empty", "Nothing installed through dcplugin yet."));
        }
    }

    async function loadBootstrap() {
        const boot = await api("/api/bootstrap");
        state.boot = boot;
        setTopStatus();
        renderHostStrip();
        renderHostChoices();
        renderDiscordPath();
        renderInstalled();
        if (!state.selectedHost) {
            state.selectedHost = boot.hosts.find(host => host.installed)?.id ?? boot.hosts[0]?.id ?? null;
            renderHostChoices();
        }
        if (boot.openUploadId && !state.pkg) {
            try {
                const upload = await api(`/api/uploads/${boot.openUploadId}`);
                state.pkg = upload;
                state.uploadId = upload.uploadId;
                renderPackage();
            } catch (error) {
                toast(error.message, "error");
            }
        }
        if (boot.openFileError) {
            toast(`Could not read that package: ${boot.openFileError}`, "error");
        }
        updateInstallButton();
    }

    function bindDropzone() {
        const dropzone = $("dropzone");
        const input = $("fileInput");
        const openPicker = () => input.click();

        dropzone.addEventListener("click", event => {
            if (event.target.closest(".link-button")) return;
            openPicker();
        });
        dropzone.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openPicker();
            }
        });
        $("browseBtn").addEventListener("click", event => {
            event.stopPropagation();
            openPicker();
        });
        input.addEventListener("change", () => {
            uploadFile(input.files?.[0]);
        });

        for (const type of ["dragenter", "dragover"]) {
            dropzone.addEventListener(type, event => {
                event.preventDefault();
                dropzone.classList.add("dragging");
            });
        }
        for (const type of ["dragleave", "dragend"]) {
            dropzone.addEventListener(type, () => dropzone.classList.remove("dragging"));
        }
        dropzone.addEventListener("drop", event => {
            event.preventDefault();
            dropzone.classList.remove("dragging");
            uploadFile(event.dataTransfer?.files?.[0]);
        });
        document.addEventListener("dragover", event => event.preventDefault());
        document.addEventListener("drop", event => {
            if (event.target.closest("#dropzone")) return;
            event.preventDefault();
        });
    }

    function bind() {
        bindDropzone();
        $("installBtn").addEventListener("click", install);
        $("allowNative").addEventListener("change", updateInstallButton);
        $("allowUnverified").addEventListener("change", updateInstallButton);
        $("refreshBtn").addEventListener("click", () => {
            loadBootstrap().then(() => toast("Refreshed.")).catch(error => toast(error.message, "error"));
        });
        window.addEventListener("beforeunload", () => {
            state.eventSource?.close();
        });
    }

    function fatal(message) {
        const drop = $("dropzone");
        if (drop) {
            drop.innerHTML = "";
            drop.append(el("div", "notice bad", message));
        }
        toast(message, "error");
    }

    if (!token) {
        fatal("This page is missing its installer token. Run `dcplugin ui` again and use the URL it prints.");
        return;
    }

    bind();
    loadBootstrap().catch(error => {
        console.error(error);
        fatal(error.message);
    });
})();
