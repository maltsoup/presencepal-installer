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
import { FluxDispatcher, React, showToast, TextInput, useEffect, useMemo, useState } from "@webpack/common";
import { findByCodeLazy } from "@webpack";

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
const GAMES_CACHE_KEY = "presencepal_games_v1";
const CURRENT_KEY = "presencepal_current_v1";
const RECENTS_KEY = "presencepal_recents_v1";
const FAVORITES_KEY = "presencepal_favorites_v1";
const SOCKET_ID = "PresencePal";
const MAX_RESULTS = 60;

interface Game {
    id: string;
    name: string;
    icon?: string;
    aliases?: string[];
    search: string;
}

interface CurrentGame {
    id: string;
    name: string;
    icon?: string;
    custom?: boolean;
}

const ShowCurrentGame = getUserSettingLazy<boolean>("status", "showCurrentGame")!;
const StatusSetting = getUserSettingLazy<string>("status", "status")!;

// `fetchApplicationsRPC` is exported from @webpack/common by Equicord-family
// mods but not by Vencord. Find the same Discord module directly so the plugin
// compiles everywhere.
const fetchApplicationsRPC = findByCodeLazy('"Invalid Origin"', ".application") as
    (socket: any, appId: string) => Promise<void>;

let previousStatus: string | null = null;
let previousDebugPid = 0;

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

        seen.add(id);
        games.push({
            id,
            name,
            icon: iconUrl(id, entry.icon_hash),
            aliases,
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

    async function play(game: CurrentGame) {
        await setGame(game);
        setCurrent(game);
        await rememberRecent(game);
        setRecents(prev => [game, ...prev.filter(entry => entry.id !== game.id)].slice(0, 8));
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
                <div>
                    <Heading tag="h5">PresencePal</Heading>
                    <Paragraph size="sm">
                        {current ? `Now playing: ${current.name}` : "No game activity set"}
                    </Paragraph>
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
