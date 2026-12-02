/*
 * PresencePal — TestCord userplugin
 *
 * Port of https://github.com/foxmanhwa/presencepal
 * Original concept & app: foxmanhwa (MIT)
 *
 * Instead of spawning a renamed process so Discord's scanner notices it,
 * this runs inside Discord and registers the selected game as Discord's own
 * debug running game. Discord's ActivityTrackingStore then treats it exactly
 * like a process-detected game: Current activity, timed session reporting,
 * Recent activity and the server's "New Player" trait.
 */

import "./styles.css";

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Divider } from "@components/Divider";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { findByCodeLazy, findByProps } from "@webpack";
import { FluxDispatcher, React, showToast, TextInput, useEffect, useMemo, useState } from "@webpack/common";

const logger = new Logger("PresencePal");
const cl = classNameFactory("vc-presencepal-");

// MallCord still exposes the legacy string-first showToast(message, type) API,
// while Vencord, Equicord and TestCord accept the native { text, variant } shape.
// Check the host API at call time so the same source works in every client.
function notify(text: string, variant: "success" | "critical" = "success") {
    if ((globalThis as any).Vencord?.Api?.isMallCord) {
        (showToast as any)(text, variant === "critical" ? "failure" : "success");
    } else {
        showToast({ text, variant });
    }
}

const GAMES_URL = "https://cdn.discordapp.com/detectables/games.json";
const GAMES_CACHE_KEY = "presencepal_games_v2";
const CURRENT_KEY = "presencepal_current_v1";
const RECENTS_KEY = "presencepal_recents_v1";
const FAVORITES_KEY = "presencepal_favorites_v1";
const PSN_CACHE_PREFIX = "presencepal_psn_v1_";
const PSN_SEARCH_URL = "https://store.playstation.com/store/api/chihiro/00_09_000/search/US/en/99/";
const PSN_RESULT_SIZE = 60;
const PSN_POSITIVE_TTL = 30 * 24 * 60 * 60 * 1000;
const PSN_NEGATIVE_TTL = 7 * 24 * 60 * 60 * 1000;
const SOCKET_ID = "PresencePal";
const MAX_RESULTS = 60;

type Platform = "desktop" | "ps5" | "ps4" | "xbox";

const PLATFORM_LABELS: Record<Platform, string> = {
    desktop: "PC",
    ps5: "PS5",
    ps4: "PS4",
    xbox: "Xbox"
};

const PLATFORM_ORDER: Platform[] = ["desktop", "ps5", "ps4", "xbox"];

// These are the only extras allowed after a store title's base game name.
// Anything else (Dungeons, Legends, a sequel number, …) is a different game.
const PSN_SAFE_SUFFIXES = new Set([
    "ps4",
    "ps5",
    "ps4 ps5",
    "ps5 ps4",
    "standard edition",
    "digital edition",
    "digital standard edition",
    "deluxe edition",
    "digital deluxe edition",
    "ultimate edition",
    "gold edition",
    "premium edition",
    "complete edition",
    "definitive edition",
    "enhanced edition",
    "legendary edition",
    "special edition",
    "anniversary edition",
    "launch edition",
    "remastered",
    "remastered edition",
    "director s cut",
    "directors cut",
    "cross gen bundle",
    "cross gen edition",
    "deluxe collection",
    "ultimate collection",
    "complete collection",
    "game of the year edition",
    "goty edition",
    "collectors edition",
    "collector s edition",
    "bundle",
    "ps5 upgrade"
]);

interface Game {
    id: string;
    name: string;
    icon?: string;
    aliases?: string[];
    xbox?: boolean;
    search: string;
}

interface CurrentGame {
    id: string;
    name: string;
    icon?: string;
    custom?: boolean;
    aliases?: string[];
    platform?: Platform;
}

interface PsnAvailability {
    ps4: boolean;
    ps5: boolean;
}

interface PsnCacheEntry extends PsnAvailability {
    checkedAt: number;
}

const ShowCurrentGame = getUserSettingLazy<boolean>("status", "showCurrentGame")!;
const StatusSetting = getUserSettingLazy<string>("status", "status")!;

// `fetchApplicationsRPC` is exported from @webpack/common by Equicord-family
// mods but not by Vencord. Find the same Discord module directly so the plugin
// compiles everywhere.
const fetchApplicationsRPC = findByCodeLazy('"Invalid Origin"', ".application") as
    (socket: any, appId: string) => Promise<void>;

// Look these up on demand. TestCord starts plugins before every webpack
// module exists, and a module-level lazy lookup can burn through its retries
// during that early boot window.
function getSocketStore(): { getSocket(): any; } | null {
    try {
        return findByProps("getSocket") as { getSocket(): any; };
    } catch {
        return null;
    }
}

function getPresenceStore(): { getLocalPresence(): any; } | null {
    try {
        return findByProps("getLocalPresence") as { getLocalPresence(): any; };
    } catch {
        return null;
    }
}

let previousStatus: string | null = null;
let previousDebugPid = 0;
let activeGame: CurrentGame | null = null;
let activePlatform: Platform = "desktop";
const PRESENCE_ORIGINAL = Symbol.for("presencepal.presenceUpdate.original");
let patchedPresenceProto: any = null;
let originalPresenceUpdate: ((...args: any[]) => void) | null = null;
let presenceWrapper: ((...args: any[]) => void) | null = null;

function isOurActivity(activity: any) {
    if (!activeGame || !activity) return false;

    // The debug-game path always supplies application_id. Matching it is more
    // precise than matching the name, which can collide with DLC or a remake.
    if (activity.application_id != null) {
        return String(activity.application_id) === activeGame.id;
    }

    return normalize(activity.name) === normalize(activeGame.name);
}

function injectPlatform(activities: any[]) {
    if (!activeGame || activePlatform === "desktop") return activities;

    let found = false;
    const patched = activities.map(activity => {
        if (found || !isOurActivity(activity)) return activity;

        found = true;
        // Clone so Discord's own activity objects are never mutated.
        return { ...activity, platform: activePlatform };
    });

    return found ? patched : activities;
}

function patchGateway(): boolean {
    try {
        const socket = getSocketStore()?.getSocket();
        if (!socket) return false;

        // presenceUpdate lives on a base gateway prototype, not on the socket
        // instance, so patching it survives reconnects.
        let proto = Object.getPrototypeOf(socket);
        while (proto && !Object.prototype.hasOwnProperty.call(proto, "presenceUpdate")) {
            proto = Object.getPrototypeOf(proto);
        }
        if (!proto) return false;

        if (patchedPresenceProto === proto && proto.presenceUpdate === presenceWrapper) return true;

        // If an earlier PresencePal instance patched this prototype, unwrap from
        // the original it saved instead of stacking wrappers.
        const original = (proto as any)[PRESENCE_ORIGINAL] ?? proto.presenceUpdate;

        const wrapper = function (this: any, status: any, since: any, activities: any, afk: any) {
            const next = Array.isArray(activities) ? injectPlatform(activities) : activities;
            return original.call(this, status, since, next, afk);
        };

        (proto as any)[PRESENCE_ORIGINAL] = original;
        proto.presenceUpdate = wrapper;

        patchedPresenceProto = proto;
        originalPresenceUpdate = original;
        presenceWrapper = wrapper;
        logger.info("Gateway presence patched for console platforms");
        return true;
    } catch (e) {
        logger.warn("Could not patch gateway presence updates", e);
        return false;
    }
}

const GATEWAY_PATCH_RETRY_MS = 1500;
const GATEWAY_PATCH_MAX_ATTEMPTS = 40;
let gatewayPatchTimer: ReturnType<typeof setTimeout> | null = null;

// Plugins start before Discord finishes loading its webpack modules. Retry
// quietly until the gateway socket exists; CONNECTION_OPEN also patches as a
// second safety net.
function scheduleGatewayPatch(attempt = 0) {
    if (gatewayPatchTimer) clearTimeout(gatewayPatchTimer);
    gatewayPatchTimer = setTimeout(() => {
        gatewayPatchTimer = null;
        if (patchGateway()) return;
        if (attempt < GATEWAY_PATCH_MAX_ATTEMPTS) scheduleGatewayPatch(attempt + 1);
    }, GATEWAY_PATCH_RETRY_MS);
}

function cancelGatewayPatchRetry() {
    if (!gatewayPatchTimer) return;
    clearTimeout(gatewayPatchTimer);
    gatewayPatchTimer = null;
}

function unpatchGateway() {
    try {
        if (patchedPresenceProto && presenceWrapper && patchedPresenceProto.presenceUpdate === presenceWrapper) {
            patchedPresenceProto.presenceUpdate = originalPresenceUpdate;
            delete patchedPresenceProto[PRESENCE_ORIGINAL];
        }
    } catch (e) {
        logger.warn("Could not restore gateway presence updates", e);
    } finally {
        patchedPresenceProto = null;
        originalPresenceUpdate = null;
        presenceWrapper = null;
    }
}

function resendPresence() {
    try {
        const socket = getSocketStore()?.getSocket();
        const presence = getPresenceStore()?.getLocalPresence();
        if (!socket || !presence) return;

        socket.presenceUpdate(presence.status, presence.since, presence.activities, presence.afk);
    } catch (e) {
        logger.warn("Could not refresh presence after changing platform", e);
    }
}

function onConnectionOpen() {
    if (patchGateway()) cancelGatewayPatchRetry();
}

interface DebugRunningGame {
    id: string;
    name: string;
    origGameName: string;
    processName: string;
    exePath: string;
    exeName: string;
    cmdLine: string;
    pid: number;
    pidPath: string[];
    windowHandle: null;
    fullscreenType: number;
    isLauncher: boolean;
    hidden: boolean;
    elevated: boolean;
    sandboxed: boolean;
    lastFocused: number;
    start: number;
}

function createDebugGame(game: CurrentGame): DebugRunningGame {
    let pid: number;
    do {
        // A fresh pid makes Discord reset the session start time when the
        // selected game changes. A stable one would keep the previous start.
        pid = Math.floor(Math.random() * 0x7fffffff) + 1;
    } while (pid === previousDebugPid);
    previousDebugPid = pid;

    return {
        id: game.id,
        name: game.name,
        origGameName: game.name,
        processName: `presencepal-${game.id}`,
        exePath: `presencepal/${game.id}`,
        exeName: game.id,
        cmdLine: "",
        pid,
        pidPath: [],
        windowHandle: null,
        fullscreenType: 0,
        isLauncher: false,
        hidden: false,
        elevated: false,
        sandboxed: false,
        lastFocused: 0,
        start: Date.now()
    };
}

async function applyGame(game: CurrentGame | null, { autoStatus = true }: { autoStatus?: boolean; } = {}) {
    if (!game) {
        activeGame = null;
        activePlatform = "desktop";

        // Removing the debug game makes Discord close the tracked session and
        // post its duration, which is what creates the Recent activity entry.
        FluxDispatcher.dispatch({
            type: "RUNNING_GAME_SET_DEBUG_GAME",
            game: null
        });

        // Clear the activity socket used by older PresencePal versions.
        FluxDispatcher.dispatch({
            type: "LOCAL_ACTIVITY_UPDATE",
            activity: null,
            socketId: SOCKET_ID
        });

        await DataStore.del(CURRENT_KEY);
        if (autoStatus) await updateStatusForActivity(false);
        return;
    }

    activeGame = game;
    activePlatform = game.platform ?? "desktop";

    if (autoStatus) await updateStatusForActivity(true);

    // Switching from the old implementation shouldn't leave a second activity
    // behind, so clear the legacy socket before registering the running game.
    FluxDispatcher.dispatch({
        type: "LOCAL_ACTIVITY_UPDATE",
        activity: null,
        socketId: SOCKET_ID
    });

    // ActivityTrackingStore watches RUNNING_GAMES_CHANGE and reports every
    // visible running game. Registering the selection as the debug running game
    // runs Discord's native session path without spawning a process or using a
    // manual rich-presence update.
    FluxDispatcher.dispatch({
        type: "RUNNING_GAME_SET_DEBUG_GAME",
        game: createDebugGame(game)
    });

    await DataStore.set(CURRENT_KEY, game);
}

function normalize(value: string) {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function iconUrl(id: string, hash?: string | null) {
    return hash ? `https://cdn.discordapp.com/app-icons/${id}/${hash}.png?size=64` : undefined;
}

async function loadGames(): Promise<Game[]> {
    const cached = await DataStore.get<Game[]>(GAMES_CACHE_KEY);
    if (Array.isArray(cached) && cached.length > 0) return cached;

    logger.info("Downloading Discord's detectable games database…");
    const response = await fetch(GAMES_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status} while loading games`);

    const raw: any[] = await response.json();
    const games: Game[] = [];
    const seen = new Set<string>();

    for (const entry of raw) {
        const id = String(entry?.id ?? "");
        const name = typeof entry?.name === "string" ? entry.name.trim() : "";
        if (!/^\d+$/.test(id) || !name || seen.has(id)) continue;

        const aliases = Array.isArray(entry.aliases)
            ? entry.aliases.filter((alias: unknown): alias is string => typeof alias === "string")
            : [];

        const skus: any[] = Array.isArray(entry.third_party_skus) ? entry.third_party_skus : [];
        const xbox = skus.some(sku => String(sku?.distributor ?? "").toLowerCase() === "xbox");

        seen.add(id);
        games.push({
            id,
            name,
            icon: iconUrl(id, entry.icon_hash),
            aliases,
            xbox,
            search: normalize([name, ...aliases].join(" "))
        });
    }

    games.sort((a, b) => a.name.localeCompare(b.name));
    await DataStore.set(GAMES_CACHE_KEY, games);
    logger.info(`Cached ${games.length} games`);
    return games;
}

function filterGames(games: Game[], query: string): Game[] {
    const q = normalize(query);
    if (!q) return [];

    const tokens = q.split(" ").filter(Boolean);
    const scored: { game: Game; score: number; }[] = [];

    for (const game of games) {
        const name = normalize(game.name);
        let score = 0;

        if (name === q) score = 100;
        else if (name.startsWith(q)) score = 80;
        else if (name.includes(q)) score = 60;
        else if (tokens.every(token => game.search.includes(token))) score = 40;
        else continue;

        // Shorter names are usually the real game rather than a DLC/edition.
        score -= Math.min(name.length / 100, 5);
        scored.push({ game, score });
    }

    scored.sort((a, b) => b.score - a.score || a.game.name.localeCompare(b.game.name));
    return scored.slice(0, MAX_RESULTS).map(entry => entry.game);
}

function matchesPsnTitle(candidate: string, title: string) {
    const normalizedCandidate = normalize(candidate);
    const normalizedTitle = normalize(title);
    if (!normalizedTitle) return false;
    if (normalizedCandidate === normalizedTitle) return true;
    if (!normalizedCandidate.startsWith(`${normalizedTitle} `)) return false;

    let suffix = normalizedCandidate.slice(normalizedTitle.length + 1);
    if (PSN_SAFE_SUFFIXES.has(suffix)) return true;

    // PSN often appends both platform markers before an edition, e.g.
    // "Game PS4 & PS5 Digital Deluxe Edition".
    suffix = suffix.replace(/^(?:ps4|ps5)(?: (?:ps4|ps5))? /, "");
    return PSN_SAFE_SUFFIXES.has(suffix);
}

async function searchPsnTitle(title: string): Promise<PsnAvailability> {
    const url = `${PSN_SEARCH_URL}${encodeURIComponent(title)}?size=${PSN_RESULT_SIZE}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`PlayStation Store returned HTTP ${response.status}`);

    const data = await response.json() as any;
    const entries: any[] = Array.isArray(data?.links) ? data.links : [];

    let ps4 = false;
    let ps5 = false;

    for (const entry of entries) {
        if (entry?.top_category !== "downloadable_game") continue;
        if (!matchesPsnTitle(String(entry?.name ?? ""), title)) continue;

        const platforms: any[] = Array.isArray(entry?.playable_platform) ? entry.playable_platform : [];
        for (const platform of platforms) {
            const value = String(platform).toLowerCase();
            if (value.includes("ps5")) ps5 = true;
            if (value.includes("ps4")) ps4 = true;
        }
    }

    return { ps4, ps5 };
}

async function getPsnAvailability(game: CurrentGame): Promise<PsnAvailability> {
    const cacheKey = PSN_CACHE_PREFIX + game.id;
    let cached: PsnCacheEntry | null = null;

    try {
        const stored = await DataStore.get<PsnCacheEntry>(cacheKey);
        if (stored && typeof stored.checkedAt === "number") cached = stored;
    } catch (e) {
        logger.warn("Could not read the PlayStation availability cache", e);
    }

    if (cached) {
        const ttl = cached.ps4 || cached.ps5 ? PSN_POSITIVE_TTL : PSN_NEGATIVE_TTL;
        if (Date.now() - cached.checkedAt < ttl) {
            return { ps4: !!cached.ps4, ps5: !!cached.ps5 };
        }
    }

    const titles: string[] = [];
    const seenTitles = new Set<string>();
    for (const title of [game.name, ...(game.aliases ?? [])]) {
        const normalized = normalize(title);
        if (!normalized || seenTitles.has(normalized)) continue;
        seenTitles.add(normalized);
        titles.push(title);
        if (titles.length === 3) break;
    }

    try {
        for (const title of titles) {
            const result = await searchPsnTitle(title);
            if (result.ps4 || result.ps5) {
                await DataStore.set(cacheKey, { ...result, checkedAt: Date.now() });
                return result;
            }
        }

        const result = { ps4: false, ps5: false };
        await DataStore.set(cacheKey, { ...result, checkedAt: Date.now() });
        return result;
    } catch (e) {
        // A stale positive result is better than hiding a console option just
        // because the store was briefly unreachable.
        if (cached) {
            logger.warn("Could not refresh PlayStation availability; using cached result", e);
            return { ps4: !!cached.ps4, ps5: !!cached.ps5 };
        }
        throw e;
    }
}

async function updateStatusForActivity(active: boolean) {
    if (!StatusSetting) return;

    if (active) {
        if (!settings.store.autoOnline || previousStatus) return;

        const status = StatusSetting.getSetting();
        if (status !== "invisible") return;

        try {
            previousStatus = status;
            await StatusSetting.updateSetting("online");
            notify("PresencePal: switched to Online so your game is visible");
        } catch (e) {
            previousStatus = null;
            logger.warn("Could not switch to Online", e);
        }
        return;
    }

    if (!previousStatus) return;

    const restore = previousStatus;
    previousStatus = null;

    try {
        // Don't undo a status the user picked while the game was running.
        if (StatusSetting.getSetting() === "online") {
            await StatusSetting.updateSetting(restore);
        }
    } catch (e) {
        logger.warn("Could not restore your previous status", e);
    }
}

async function setGame(game: CurrentGame) {
    await applyGame(game);
    notify(`PresencePal: now playing ${game.name}`);
}

async function stopGame() {
    await applyGame(null);
    notify("PresencePal: game activity cleared");
}

async function rememberRecent(game: CurrentGame) {
    const recents = (await DataStore.get<CurrentGame[]>(RECENTS_KEY)) ?? [];
    const next = [game, ...recents.filter(entry => entry.id !== game.id)].slice(0, 8);
    await DataStore.set(RECENTS_KEY, next);
}

async function toggleFavorite(game: CurrentGame) {
    const favorites = (await DataStore.get<CurrentGame[]>(FAVORITES_KEY)) ?? [];
    const exists = favorites.some(entry => entry.id === game.id);
    const next = exists
        ? favorites.filter(entry => entry.id !== game.id)
        : [game, ...favorites].slice(0, 24);

    await DataStore.set(FAVORITES_KEY, next);
    return !exists;
}

function GameRow({ game, current, favorite, onPlay, onFavorite }: {
    game: CurrentGame;
    current: CurrentGame | null;
    favorite: boolean;
    onPlay: () => void;
    onFavorite: () => void;
}) {
    const isCurrent = current?.id === game.id;

    return (
        <div className={cl("row", { current: isCurrent })}>
            {game.icon
                ? <img className={cl("icon")} src={game.icon} alt="" />
                : <div className={cl("icon", "placeholder")}>{game.name[0]}</div>}
            <span className={cl("name")} title={game.name}>{game.name}</span>
            <button
                className={cl("star", { "star-active": favorite })}
                title={favorite ? "Remove from favorites" : "Add to favorites"}
                onClick={onFavorite}
            >
                {favorite ? "★" : "☆"}
            </button>
            <Button size="small" variant={isCurrent ? "secondary" : "primary"} onClick={onPlay}>
                {isCurrent ? "Replay" : "Play"}
            </Button>
        </div>
    );
}

function GamePicker() {
    const [games, setGames] = useState<Game[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [query, setQuery] = useState("");
    const [current, setCurrent] = useState<CurrentGame | null>(null);
    const [recents, setRecents] = useState<CurrentGame[]>([]);
    const [favorites, setFavorites] = useState<CurrentGame[]>([]);
    const [customName, setCustomName] = useState("");
    const [customAppId, setCustomAppId] = useState("");
    const [customLoading, setCustomLoading] = useState(false);

    const showCurrentGame = ShowCurrentGame.useSetting();
    const status = StatusSetting.useSetting();

    useEffect(() => {
        let cancelled = false;

        (async () => {
            try {
                const [loaded, savedCurrent, savedRecents, savedFavorites] = await Promise.all([
                    loadGames(),
                    DataStore.get<CurrentGame>(CURRENT_KEY),
                    DataStore.get<CurrentGame[]>(RECENTS_KEY),
                    DataStore.get<CurrentGame[]>(FAVORITES_KEY)
                ]);

                if (cancelled) return;
                setGames(loaded);
                setCurrent(savedCurrent ?? null);
                setRecents(savedRecents ?? []);
                setFavorites(savedFavorites ?? []);
            } catch (e) {
                if (!cancelled) setError((e as Error).message);
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();

        return () => { cancelled = true; };
    }, []);

    const results = useMemo(() => filterGames(games, query), [games, query]);

    const favoriteIds = useMemo(() => new Set(favorites.map(game => game.id)), [favorites]);

    const [psn, setPsn] = useState<(PsnAvailability & { id: string; }) | null>(null);
    const [psnPending, setPsnPending] = useState(false);

    const psnForCurrent = current && psn?.id === current.id ? psn : null;
    const xboxAvailable = !!current && !current.custom
        && games.some(game => game.id === current.id && game.xbox);

    const availablePlatforms = useMemo(() => {
        const available = new Set<Platform>(["desktop"]);
        if (psnForCurrent?.ps5) available.add("ps5");
        if (psnForCurrent?.ps4) available.add("ps4");
        if (xboxAvailable) available.add("xbox");
        return PLATFORM_ORDER.filter(platform => available.has(platform));
    }, [psnForCurrent, xboxAvailable]);

    useEffect(() => {
        if (!current || current.custom) {
            setPsn(null);
            setPsnPending(false);
            return;
        }

        let cancelled = false;
        setPsn(null);
        setPsnPending(true);

        getPsnAvailability(current)
            .then(result => {
                if (cancelled) return;
                setPsn({ id: current.id, ...result });
            })
            .catch(e => {
                if (!cancelled) logger.warn(`Could not check PlayStation availability for ${current.name}`, e);
            })
            .finally(() => {
                if (!cancelled) setPsnPending(false);
            });

        return () => { cancelled = true; };
    }, [current?.id, current?.custom]);

    // A restored or previously selected platform may no longer be supported
    // (or the game may have been a custom app). Fall back to a plain PC
    // presence rather than sending a platform we cannot confirm.
    useEffect(() => {
        if (!current) return;

        const platform = current.platform ?? "desktop";
        if (platform === "desktop") return;

        if (platform === "xbox") {
            if (!xboxAvailable) void changePlatform("desktop");
            return;
        }

        if (!psnForCurrent) return;
        if (!psnForCurrent[platform]) void changePlatform("desktop");
    }, [current?.id, current?.platform, xboxAvailable, psnForCurrent]);

    async function changePlatform(platform: Platform) {
        if (!current) return;
        if ((current.platform ?? "desktop") === platform) return;

        const next: CurrentGame = { ...current, platform };
        setCurrent(next);
        activeGame = next;
        activePlatform = platform;
        resendPresence();

        try {
            await DataStore.set(CURRENT_KEY, next);
        } catch (e) {
            logger.warn("Could not save the selected platform", e);
        }
    }

    async function play(game: CurrentGame) {
        const next: CurrentGame = {
            ...game,
            platform: current?.id === game.id ? current.platform ?? "desktop" : "desktop"
        };

        await setGame(next);
        setCurrent(next);
        await rememberRecent(next);
        setRecents(prev => [next, ...prev.filter(entry => entry.id !== next.id)].slice(0, 8));
    }

    async function stop() {
        await stopGame();
        setCurrent(null);
    }

    async function favorite(game: CurrentGame) {
        const added = await toggleFavorite(game);
        setFavorites(prev => added
            ? [game, ...prev.filter(entry => entry.id !== game.id)].slice(0, 24)
            : prev.filter(entry => entry.id !== game.id)
        );
    }

    async function playCustom() {
        const appId = customAppId.trim();
        if (!/^\d{16,21}$/.test(appId)) {
            notify("That application ID does not look valid", "critical");
            return;
        }

        setCustomLoading(true);
        try {
            // Discord only accepts activities for registered applications.
            // Look the app up so its real name and icon are used.
            const socket: any = {};
            await fetchApplicationsRPC(socket, appId);

            const app = socket.application;
            const name = customName.trim() || app?.name;
            if (!name) {
                notify("No Discord application found with that ID", "critical");
                return;
            }

            const game: CurrentGame = {
                id: appId,
                name,
                icon: iconUrl(appId, app?.icon),
                custom: true
            };

            await play(game);
            setCustomName("");
            setCustomAppId("");
        } catch (e) {
            notify(`Could not look up that application: ${(e as Error).message ?? e}`, "critical");
        } finally {
            setCustomLoading(false);
        }
    }

    if (loading) {
        return <Paragraph>Loading Discord's game database…</Paragraph>;
    }

    if (error) {
        return <Paragraph>Could not load the game database: {error}</Paragraph>;
    }

    return (
        <div className={cl("root")}>
            <div className={cl("status")}>
                <div className={cl("status-text")}>
                    <Heading tag="h5">PresencePal</Heading>
                    <Paragraph size="sm">
                        {current ? `Now playing: ${current.name}` : "No game activity set"}
                    </Paragraph>
                    {current && !current.custom && (availablePlatforms.length > 1 || psnPending) && (
                        <div className={cl("platforms")}>
                            <span className={cl("platform-label")}>Show as</span>
                            {availablePlatforms.map(platform => (
                                <Button
                                    key={platform}
                                    size="small"
                                    variant={(current.platform ?? "desktop") === platform ? "primary" : "secondary"}
                                    onClick={() => changePlatform(platform)}
                                    title={platform === "desktop"
                                        ? "Plain PC activity"
                                        : `Show this activity as playing on ${PLATFORM_LABELS[platform]}`}
                                >
                                    {PLATFORM_LABELS[platform]}
                                </Button>
                            ))}
                            {psnPending && <span className={cl("platform-hint")}>Checking PlayStation…</span>}
                        </div>
                    )}
                </div>
                {current && <Button variant="dangerPrimary" size="small" onClick={stop}>Stop</Button>}
            </div>

            {!showCurrentGame && (
                <Card variant="warning">
                    <Paragraph size="sm">
                        Activity Sharing is disabled, so nobody can see this activity.{" "}
                        <Button size="small" variant="secondary" onClick={() => ShowCurrentGame.updateSetting(true)}>
                            Enable it
                        </Button>
                    </Paragraph>
                </Card>
            )}

            {current && showCurrentGame && status === "invisible" && (
                <Card variant="warning">
                    <Paragraph size="sm">
                        Your status is Invisible, so Discord hides game activity.{" "}
                        <Button size="small" variant="secondary" onClick={() => StatusSetting.updateSetting("online")}>
                            Go Online
                        </Button>
                    </Paragraph>
                </Card>
            )}

            <TextInput
                type="text"
                placeholder={`Search ${games.length.toLocaleString()} games…`}
                value={query}
                onChange={setQuery}
                autoFocus
            />

            {query ? (
                <div className={cl("list")}>
                    {results.length === 0 && <Paragraph size="sm">No games found.</Paragraph>}
                    {results.map(game => (
                        <GameRow
                            key={game.id}
                            game={game}
                            current={current}
                            favorite={favoriteIds.has(game.id)}
                            onPlay={() => play(game)}
                            onFavorite={() => favorite(game)}
                        />
                    ))}
                </div>
            ) : (
                <>
                    {favorites.length > 0 && (
                        <>
                            <Heading tag="h5">Favorites</Heading>
                            <div className={cl("list")}>
                                {favorites.map(game => (
                                    <GameRow
                                        key={game.id}
                                        game={game}
                                        current={current}
                                        favorite
                                        onPlay={() => play(game)}
                                        onFavorite={() => favorite(game)}
                                    />
                                ))}
                            </div>
                        </>
                    )}

                    {recents.length > 0 && (
                        <>
                            <Heading tag="h5">Recently played</Heading>
                            <div className={cl("list")}>
                                {recents.map(game => (
                                    <GameRow
                                        key={game.id}
                                        game={game}
                                        current={current}
                                        favorite={favoriteIds.has(game.id)}
                                        onPlay={() => play(game)}
                                        onFavorite={() => favorite(game)}
                                    />
                                ))}
                            </div>
                        </>
                    )}
                </>
            )}

            <Divider />

            <details className={cl("custom")}>
                <summary>Custom game (Discord application ID)</summary>
                <Paragraph size="sm">
                    Discord only accepts activities for registered applications. Enter the
                    game's Discord application ID and its name and icon will be looked up.
                </Paragraph>
                <div className={cl("customFields")}>
                    <TextInput
                        type="text"
                        placeholder="Display name (optional)"
                        value={customName}
                        onChange={setCustomName}
                    />
                    <TextInput
                        type="text"
                        placeholder="Discord application ID"
                        value={customAppId}
                        onChange={setCustomAppId}
                        maxLength={21}
                    />
                    <Button
                        size="small"
                        onClick={playCustom}
                        disabled={customLoading || !/^\d{16,21}$/.test(customAppId.trim())}
                    >
                        {customLoading ? "Looking up…" : "Set"}
                    </Button>
                </div>
            </details>
        </div>
    );
}

const settings = definePluginSettings({
    autoResume: {
        type: OptionType.BOOLEAN,
        description: "Restore the last selected game when Discord starts",
        default: true
    },
    autoOnline: {
        type: OptionType.BOOLEAN,
        description: "Switch to Online when you pick a game so friends can see it (restores your previous status when stopped)",
        default: true
    },
    picker: {
        type: OptionType.COMPONENT,
        description: "",
        component: GamePicker
    }
});

function findGameByName(games: Game[], name: string): Game | undefined {
    const exact = games.find(game => normalize(game.name) === normalize(name));
    if (exact) return exact;
    return filterGames(games, name)[0];
}

export default definePlugin({
    id: "presencepal",
    name: "PresencePal",
    description: "Set your Discord game activity to any game Discord can detect, including mobile games",
    authors: [{ name: "foxmanhwa (original), TestCord port", id: 0n }],
    tags: ["Activity", "Customisation", "Utility", "Commands"],
    searchTerms: ["presence", "game", "activity", "mobile", "rich presence", "rpc"],
    requiresRestart: false,
    settings,

    async start() {
        // Patch immediately when the socket is already there, and only fall
        // back to polling while Discord is still booting.
        if (!patchGateway()) scheduleGatewayPatch();
        FluxDispatcher.subscribe("CONNECTION_OPEN", onConnectionOpen);
        FluxDispatcher.subscribe("CONNECTION_RESUMED", onConnectionOpen);

        if (!settings.store.autoResume) return;

        try {
            const current = await DataStore.get<CurrentGame>(CURRENT_KEY);
            // Don't force the status to Online on startup; only do that when the
            // user explicitly picks a game.
            if (current) await applyGame(current, { autoStatus: false });
        } catch (e) {
            // A plugin that throws during startup can be quarantined by the host.
            // Keeping the settings and saved game intact lets the user try again.
            logger.warn("Could not restore the previous game activity", e);
        }
    },

    stop() {
        cancelGatewayPatchRetry();
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", onConnectionOpen);
        FluxDispatcher.unsubscribe("CONNECTION_RESUMED", onConnectionOpen);

        activeGame = null;
        activePlatform = "desktop";

        try {
            FluxDispatcher.dispatch({
                type: "RUNNING_GAME_SET_DEBUG_GAME",
                game: null
            });

            FluxDispatcher.dispatch({
                type: "LOCAL_ACTIVITY_UPDATE",
                activity: null,
                socketId: SOCKET_ID
            });

            void updateStatusForActivity(false).catch(e =>
                logger.warn("Could not reset the online status while stopping", e)
            );
        } catch (e) {
            logger.warn("Could not clear the game activity while stopping", e);
        } finally {
            unpatchGateway();
        }
    },

    commands: [
        {
            name: "presencepal",
            description: "Set your game activity to any Discord-detectable game",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "game",
                    description: "Game name, e.g. Clash Royale",
                    type: ApplicationCommandOptionType.STRING,
                    required: true
                }
            ],
            async execute(options, { channel }) {
                const name = findOption<string>(options, "game", "");
                if (!name) return;

                try {
                    const games = await loadGames();
                    const game = findGameByName(games, name);

                    if (!game) {
                        sendBotMessage(channel.id, { content: `PresencePal: no game found for **${name}**.` });
                        return;
                    }

                    await setGame(game);
                    await rememberRecent(game);
                    sendBotMessage(channel.id, { content: `PresencePal: now playing **${game.name}**.` });
                } catch (e) {
                    sendBotMessage(channel.id, { content: `PresencePal failed: ${(e as Error).message}` });
                }
            }
        },
        {
            name: "presencepal-stop",
            description: "Clear the game activity set by PresencePal",
            inputType: ApplicationCommandInputType.BUILT_IN,
            async execute(_, { channel }) {
                await stopGame();
                sendBotMessage(channel.id, { content: "PresencePal: game activity cleared." });
            }
        }
    ]
});
