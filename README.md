# dcplugin

A friend-friendly package format and installer for Discord client-mod plugins.

A `.dcplugin` file contains a plugin's source plus a manifest with per-file
SHA-256 hashes. The installer verifies the archive, shows you what the plugin
can do, copies it into the source tree of the mod you already use, rebuilds that
mod, and deploys the result to the mod's normal config directory. One package
works with:

- **Vencord**
- **Equicord**
- **TestCord**
- **MallCord**

These projects share the Vencord plugin API. They compile `src/userplugins` into
the client at build time, so there is no runtime "load any plugin" API to target.
That is why the installer rebuilds the selected mod instead of injecting files
into an already-built bundle.

> **Risk notice:** a plugin runs with Discord and Electron privileges. A
> `.dcplugin` is executable code, not a theme. Only install packages from people
> you trust. Third-party client mods can also put your Discord account at risk.
> dcplugin never uploads your files; the UI only listens on `127.0.0.1`.

## Download

[Download the latest release](https://github.com/maltsoup/presencepal-installer/releases/latest).
The ZIP contains the package, one-click Windows/macOS launchers, the installer
source, and a short `START-HERE.txt`.

**Windows:** extract the whole ZIP, then double-click
`Install PresencePal.cmd`. You do not need Node.js, git or a file association;
the launcher downloads a private Node 22 build if needed. If SmartScreen warns
about the script, open the source to review it, then choose **More info → Run
anyway**.

**macOS:** extract the ZIP and double-click `Install PresencePal.command`.

## For friends: install a package

You need:

- Discord installed and closed
- About 10 minutes and a few hundred MB of free space for the first build
- Node.js 22 or newer is optional: the launcher downloads a private copy into
  `dcplugin/tools/node` if it cannot find one. You can also point it at a
  specific binary with `DCPLUGIN_NODE=/path/to/node`.
- `git` is recommended. If it is missing, dcplugin downloads a source archive
  instead (slightly less precise version pinning).

The quickest path is to use the release ZIP above. If you have the installer
source instead, start it directly:

```sh
bin/dcplugin ~/Downloads/PresencePal-1.0.0.dcplugin
```

```bat
bin\dcplugin.cmd %USERPROFILE%\Downloads\PresencePal-1.0.0.dcplugin
```

Any of these starts a local page in your browser. Drop in the package if it is
not preloaded, pick your mod, read the permissions, and click
**Rebuild & install**. When it finishes, start Discord.

To make future `.dcplugin` files open on double-click, register the file type
once:

```sh
# Linux
bin/install-file-association.sh

# macOS
bin/install-file-association-macos.sh
```

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File bin\install-file-association.ps1
```

You can also do the same from a terminal:

```sh
bin/dcplugin install PresencePal-1.0.0.dcplugin
```

On Windows use `bin\dcplugin.cmd` in place of `bin/dcplugin`. The CLI prints the
package details and asks before changing anything. Useful flags:

```sh
# Preview the source, build and deploy paths without touching anything
bin/dcplugin install PresencePal-1.0.0.dcplugin --dry-run

# Pick a mod explicitly
bin/dcplugin install PresencePal-1.0.0.dcplugin --host equicord

# Use an existing mod checkout
bin/dcplugin install PresencePal-1.0.0.dcplugin --host vencord --source ~/Vencord

# Do the build but do not deploy or patch Discord
bin/dcplugin install PresencePal-1.0.0.dcplugin --host vencord --build-only
```

Close Discord completely before a real install. If Windows keeps Discord in the
tray, quit it from the tray menu as well.

### Managing what you installed

```sh
bin/dcplugin list
bin/dcplugin repair                 # rebuild every recorded host
bin/dcplugin remove presencepal     # remove one package
bin/dcplugin hosts                  # see detected mods and paths
bin/dcplugin doctor                 # Node, npm, pnpm, git, Discord paths
```

`repair` is useful after a mod update overwrites your build. It restores recorded
packages from the local package cache, rebuilds, and re-deploys.

## How installation works

For the selected host, dcplugin:

1. **Validates** `plugin.json`, every file hash, path names, size limits and
   compatibility metadata.
2. **Finds or clones** that mod's source. TestCord can reuse its installed
   source cache; other mods are cloned from their upstream repository.
3. **Copies** the plugin payload into `src/userplugins/<pluginName>`.
4. **Installs dependencies** with the pnpm version the mod pins in
   `packageManager`, then runs the mod's own build script.
5. **Copies the built artifact** into the mod's normal config directory:

   | Mod | Artifact | Deployed to | Discord loads |
   | --- | --- | --- | --- |
   | Vencord | `dist/` | `~/.config/Vencord/dist` | `dist/patcher.js` |
   | Equicord | `dist/desktop.asar` | `~/.config/Equicord/equicord.asar` | `equicord.asar` |
   | TestCord | `dist/desktop.asar` | `~/.config/TestCord/testcord.asar` | `testcord.asar` |
   | MallCord | `dist/desktop/` | `~/.config/MallCord/dist/desktop` | `dist/desktop/patcher.js` |

   On Windows and macOS the config roots are the usual roaming/application
   support directories; on Linux dcplugin follows `XDG_CONFIG_HOME`.
6. **Patches Discord's `app.asar`** into a small loader that requires the file
   above. The real bundle is kept as `_app.asar` in the same `resources`
   directory. MallCord uses a directory stub because that is what MallCord's own
   uninstaller expects; the other hosts use a standard asar file stub.
7. **Records** the package in `~/.config/dcplugin/state.json` and keeps a copy in
   `~/.local/share/dcplugin/packages/` so repair works later.

The previous built artifact is kept as a timestamped `.dcplugin-bak-*` file. If
an install fails after the artifact is copied, dcplugin puts the previous
artifact and the previous `app.asar` back.

### Flatpak

dcplugin finds system and per-user Flatpak Discord installs. When it patches a
Flatpak install it also runs:

```sh
flatpak override --user com.discordapp.Discord --filesystem=<mod config dir>
```

so the sandbox can read the deployed loader. System-wide Flatpak installs may
need the same command with `sudo`. If the override cannot be applied, the
installer prints the exact command to run.

## For plugin authors

Minimum layout:

```
MyPlugin/
├── plugin.json
├── index.tsx        # or index.ts, at the package root
└── styles.css       # optional; usually imported by index.tsx
```

`plugin.json`:

```json
{
    "schema": 1,
    "id": "my-plugin",
    "name": "My Plugin",
    "pluginName": "MyPlugin",
    "version": "1.0.0",
    "description": "What it does",
    "author": "you",
    "license": "MIT",
    "entry": "index.tsx",
    "styles": "styles.css",
    "compatibility": {
        "vencord": ">=1.0.0",
        "equicord": ">=1.0.0",
        "testcord": ">=1.0.0",
        "mallcord": ">=1.0.0"
    },
    "permissions": ["discord-api", "settings", "storage", "network", "theme"]
}
```

- `pluginName` is both the install folder name under `src/userplugins` and the
  name the plugin loader expects.
- `entry` must be exactly `index.tsx` or `index.ts` at the archive root.
- `styles` and `native` are optional. Declaring `native` (or including
  `native.ts`) makes the installer require explicit native-code consent.
- `compatibility` uses the small semver subset documented in `SPEC.md`.
- `permissions` is a review vocabulary, not an enforcement sandbox. Use
  `discord-api`, `settings`, `storage`, `native`, `network`, `filesystem`,
  `clipboard`, `notifications`, `theme`.

Pack it:

```sh
bin/dcplugin pack examples/presencepal -o dist/presencepal-1.0.0.dcplugin
bin/dcplugin inspect dist/presencepal-1.0.0.dcplugin
```

`pack` writes a sorted list of payload paths and per-file SHA-256 hashes into
`plugin.json`. It refuses symlinks, absolute paths, `..` segments, duplicate
names, secrets such as `.env`, and oversized archives.

See [`SPEC.md`](SPEC.md) for the byte-level format, validation limits and host
deployment contracts.

## Troubleshooting

**"Discord is running"** — close every Discord window and tray icon, then press
Refresh in the UI or rerun the CLI command. `--force` exists for emergencies but
is not recommended.

**"Discord looks partially patched"** — `app.asar` is a stub but `_app.asar` is
missing, usually because an old installer was interrupted or Discord updated
while patched. Reinstall Discord with its official installer, then try again.

**"This package has no integrity map"** — it was not made with `dcplugin pack`.
Only continue if you trust the author and have reviewed the files; the CLI needs
`--allow-unverified`, the UI has a checkbox.

**Build runs out of memory** — set a larger heap before running:
`NODE_OPTIONS=--max-old-space-size=8192`. Some mods' own `testTsc` scripts need
much more memory; the installer only runs the build script, not the tests.

**Mod updated and the plugin disappeared** — run `dcplugin repair`. TestCord and
other mods replace their compiled bundle on update; the plugin source in
`src/userplugins` may also be removed by an update.

**A custom source has local changes** — dcplugin will not discard tracked edits.
If the tree is already at the recorded commit it builds the dirty tree and says
so. If it is at a different commit the install stops, because building that
revision would silently produce the wrong bundle. Commit or stash the changes,
or reinstall the mod's own source.

**"No supported mod was detected"** — pick a host in the UI, or pass `--host`.
dcplugin can install into a mod that is not on disk yet; it will clone/build it
and then deploy to that mod's standard config directory.

## Development

```sh
node test/run.mjs
```

The tests cover ZIP safety and CRCs, manifest validation, integrity failures,
semver compatibility, asar stub bytes, rollback behavior, source pinning, and
the deployment layout for all four hosts. They do not need network access.

Build the distributable ZIP and update the checksums with:

```sh
node scripts/release.mjs
```

Attach `dist/presencepal-1.0.0.dcplugin`, `dist/dcplugin-0.1.0.zip`, and
`dist/SHA256SUMS` to a GitHub release.

## Security

See [`SECURITY.md`](SECURITY.md). A `.dcplugin` is executable code, not a
sandboxed theme.

## License

GPL-3.0-or-later. PresencePal itself is MIT by its original author; see
`NOTICE` and `examples/presencepal/plugin.json`.
