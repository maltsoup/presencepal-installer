# `.dcplugin` format and installer contract

Version 0.1.0. This document is the source of truth for the package format, the
validation rules, and how dcplugin deploys into each supported mod.

## 1. Container

A `.dcplugin` file is a ZIP archive. It is intentionally a plain ZIP so friends
can rename it to `.zip` and inspect it with any archive tool.

Requirements:

- `plugin.json` must exist at the archive root.
- Payload paths use `/` separators and relative names only.
- The archive must contain at least the entry file.
- No symlinks, hard links, directories as entries, drive letters, absolute
  paths, empty segments, `.` segments, `..` segments, backslashes or NUL bytes.
- Duplicate names are rejected case-insensitively.
- Limits enforced by the loader: 512 entries, 32 MiB per file, 128 MiB total,
  255 characters per path.
- Supported compression: stored (method 0) and deflate (method 8). The built-in
  writer uses deflate level 9 and sets the UTF-8 name flag.
- CRC-32 is verified for every entry.

`pack` additionally refuses symlinks, skips `.git`, `node_modules`, build output,
lockfiles, dotenv files, private keys and logs, and caps payloads at 128 MiB.

## 2. `plugin.json`

Example:

```json
{
    "schema": 1,
    "id": "presencepal",
    "name": "PresencePal",
    "pluginName": "PresencePal",
    "version": "1.0.0",
    "description": "Set your Discord game activity to any game Discord can detect.",
    "author": "foxmanhwa (original), TestCord port",
    "license": "MIT",
    "homepage": "https://github.com/foxmanhwa/presencepal",
    "entry": "index.tsx",
    "styles": "styles.css",
    "native": "native.ts",
    "compatibility": {
        "vencord": ">=1.0.0",
        "equicord": ">=1.0.0",
        "testcord": ">=1.0.0",
        "mallcord": ">=1.0.0"
    },
    "permissions": ["discord-api", "settings", "storage", "network", "theme"],
    "files": ["index.tsx", "native.ts", "styles.css"],
    "integrity": {
        "index.tsx": "<64 hex characters>",
        "native.ts": "<64 hex characters>",
        "styles.css": "<64 hex characters>"
    }
}
```

### Fields

| Field | Required | Rules |
| --- | --- | --- |
| `schema` | yes | Must be `1`. |
| `id` | yes | 2–64 characters, lowercase `a-z`, `0-9`, `.`, `_`, `-`; must start with a letter or digit. Stable across versions. |
| `name` | yes | Human display name, 1–80 characters. |
| `pluginName` | yes | Install folder name and loader name. Starts with a letter; only letters, digits, `_`. Must match the plugin's module/folder convention. |
| `version` | yes | `MAJOR.MINOR.PATCH` with optional prerelease/build suffix. |
| `description` | no | Up to 2000 characters. Shown before install. |
| `author` | no | Up to 2000 characters. |
| `license` | no | Up to 2000 characters. |
| `homepage` | no | Up to 2000 characters. |
| `entry` | no | Defaults to `index.tsx`. Must be exactly `index.tsx` or `index.ts` and must exist at archive root. |
| `styles` | no | Relative `.css` path, must exist if declared. |
| `native` | no | Relative `.ts` path, must exist if declared. Presence triggers native-code consent. |
| `compatibility` | no | Object keyed by host id (`vencord`, `equicord`, `testcord`, `mallcord`) with semver range strings. Unknown keys produce a warning. |
| `permissions` | no | Array of permission strings. Unknown permissions produce a warning. Duplicates are removed. |
| `files` | no | Sorted payload path list written by `pack`. |
| `integrity` | no | Object mapping every payload path to a lowercase SHA-256 hex digest, written by `pack`. |

If `integrity` is present, it must list **every** payload file and no others. A
missing entry, an extra file, or a hash mismatch is a hard error. This prevents
a file from being smuggled into an otherwise valid package.

If `native.ts` exists but `native` is not declared, `pack` adds the declaration
and emits a warning; the loader treats native presence as native code even if the
manifest forgot the field.

### Permissions vocabulary

| Permission | Meaning shown to the user |
| --- | --- |
| `discord-api` | Read and change Discord client state |
| `settings` | Add settings to the plugin page |
| `storage` | Store data in Discord's DataStore |
| `native` | Run code in Discord's main process |
| `network` | Make network requests |
| `filesystem` | Read or write local files |
| `clipboard` | Read or write the clipboard |
| `notifications` | Show notifications |
| `theme` | Inject CSS into the client |

Permissions are a review aid, not a sandbox. A Vencord plugin runs with normal
Electron renderer privileges and can do anything the user can do.

### Compatibility ranges

Supported syntax is deliberately small:

- `*` or `any`: always compatible.
- Exact: `1.2.3`
- Comparators: `>=1.0.0`, `>1.0.0`, `<=2.0.0`, `<2.0.0`, `=1.2.3`
- Caret: `^1.2.3` means `>=1.2.3 <2.0.0`
- Tilde: `~1.2.3` means `>=1.2.3 <1.3.0`
- AND: space-separated terms, e.g. `>=1.0.0 <2.0.0`
- OR: `||`, e.g. `^1.0.0 || ^2.0.0`

A host with no declared range is allowed with a warning. A host version that
does not satisfy the range blocks installation unless `--force` is used. Unknown
manifest keys are preserved and ignored.

## 3. Packing algorithm

`pack`:

1. Reads and validates `plugin.json`.
2. Walks the directory, skipping blocked names and symlinks.
3. Requires the entry file, and the styles/native file when declared.
4. Optionally warns if the entry does not contain `definePlugin(`.
5. Sorts payload paths, computes SHA-256 for each payload file, and writes
   `files` + `integrity` back into the manifest.
6. Rejects payloads over 128 MiB total or 32 MiB per file.
7. Writes `plugin.json` first, then payload files in sorted order, using a ZIP
   with deflate compression and a fixed DOS timestamp for reproducibility.

Installing a package does **not** execute anything from the archive directly.
The payload is extracted into a mod source tree where the mod's build compiles
it, exactly like a normal plugin.

## 4. Host deployment contract

All four hosts compile `src/userplugins` at build time. They do not share a
runtime plugin loader. The installer therefore builds the selected host and then
writes the host's normal deployment layout.

| Host | Build script | Build artifact | Config root | Deployed artifact | Loader file |
| --- | --- | --- | --- | --- | --- |
| Vencord | `pnpm build` | `dist/` | `$XDG_CONFIG_HOME/Vencord` (or platform equivalent) | `<root>/dist` | `<root>/dist/patcher.js` |
| Equicord | `pnpm build` | `dist/desktop.asar` | `$XDG_CONFIG_HOME/Equicord` | `<root>/equicord.asar` | `<root>/equicord.asar` |
| TestCord | `pnpm buildStandalone` | `dist/desktop.asar` | `$XDG_CONFIG_HOME/TestCord` | `<root>/testcord.asar` | `<root>/testcord.asar` |
| MallCord | `pnpm build` | `dist/desktop/` | `$XDG_CONFIG_HOME/MallCord` | `<root>/dist/desktop` | `<root>/dist/desktop/patcher.js` |

Platform config roots:

- Linux/BSD: `$XDG_CONFIG_HOME` or `~/.config`
- macOS: `~/Library/Application Support`
- Windows: `%APPDATA%` (Roaming)

### Discord `app.asar` loader

The original `app.asar` is renamed to `_app.asar` in the same `resources`
directory. A small loader takes its place.

For Vencord, Equicord and TestCord the loader is an asar file stub containing:

```
index.js       require("/absolute/path/to/patcher-or-asar")
package.json   {"name":"discord","main":"index.js"}
```

The stub is a valid Chromium Pickle archive:

```
offset 0   UInt32LE 4
offset 4   UInt32LE headerLength       (header pickle length)
offset 8   UInt32LE headerPayloadSize  (headerLength - 4)
offset 12  UInt32LE jsonLength         (unpadded JSON length)
offset 16  JSON header, NUL-padded to a 4 byte boundary
...        index.js bytes
...        package.json bytes
```

`headerPayloadSize = align4(jsonLength) + 4`, `headerLength =
headerPayloadSize + 4`. The JSON header uses `offset: "0"` for `index.js` and
`offset: "<index size>"` for `package.json`. This is the same layout produced by
Vencord's, Equicord's and MallCord's installers.

MallCord uses a **directory** `app.asar` instead, because MallCord's own
uninstaller removes a directory stub and otherwise expects to rename `_app.asar`
over it:

```
app.asar/
├── index.js       require("<root>/dist/desktop/patcher.js");
└── package.json   {"name":"discord","main":"index.js"}
```

Deployment is transactional:

1. Build into the source tree.
2. Copy the artifact to a temporary sibling of the destination.
3. Rename the existing destination to `.dcplugin-bak-<timestamp>`.
4. Rename the temporary copy into place.
5. Rename an existing loader to a temporary sibling, write the new loader, then
   delete the old loader.
6. On success, prune old `.dcplugin-bak-*` copies (keep the newest three).

If any step fails, the previous artifact and loader are restored. Discord's
`_app.asar` is never overwritten when it already exists, so refreshing a build
does not destroy the vanilla bundle.

### TestCord metadata

TestCord's updater reads
`<root>/testcord.asar.installer.json`. dcplugin merges its changes into that
file and updates `sha256` to the new archive hash, preserving `branch`, `hash`
and `origin`.

### Flatpak

Flatpak Discord installs are discovered under the system and per-user app
directories. If the selected install is a Flatpak, dcplugin adds a filesystem
override for the mod config directory so the sandbox can require the loader:

```sh
flatpak override [--user] com.discordapp.Discord --filesystem=<mod config dir>
```

### Build-script fallback

Some hosts change their package scripts between releases. Before running the
host's build script, dcplugin reads `package.json` and looks for a nested
`pnpm <name>` step whose `<name>` is not defined in `scripts`. If the host has a
declared fallback, dcplugin logs the skipped step and runs the fallback instead.
MallCord currently declares `build` as `pnpm depCheck && node …`, but has no
`depCheck` script, so dcplugin runs
`node --require=./scripts/suppressExperimentalWarnings.js scripts/build/build.mjs`
directly. Normal failures still abort the install; the fallback is only used for
a known-missing script step or a matching pnpm "command not found" failure.

### Source resolution

Order for each host:

1. `--source <dir>` / `DCPLUGIN_SOURCE_<HOST>`.
2. Saved source in `~/.config/dcplugin/config.json`.
3. Common local checkouts (`~/Vencord`, `~/.cache/vencord-src`, etc.).
4. A managed clone under `~/.local/share/dcplugin/sources/<host>`.
5. A GitHub/GitLab source archive when git is unavailable.

If an installed host records a commit (currently TestCord), the source is pinned
to it when the tree is clean. Tracked local modifications are never discarded.
If the tree has tracked changes and is already at the recorded commit, the build
uses it with a warning. If it is at a different commit, the install stops with
an error instead of silently building the wrong revision; commit or discard the
changes, or reinstall the host's source, and try again.

## 5. Launchers and Node bootstrap

`bin/dcplugin` (POSIX) and `bin/dcplugin.cmd` + `bin/dcplugin.ps1` (Windows)
are thin launchers:

- A `.dcplugin` first argument is rewritten to `open <file>`, so double-click
  and drag-and-drop work.
- `DCPLUGIN_NODE` overrides the Node executable.
- If no compatible Node (>= 22) is found on `PATH`, the launcher downloads the
  latest Node 22 release for the platform into
  `<data>/dcplugin/tools/node/<version>/`. Linux and macOS use the official
  `tar.gz` plus `SHASUMS256.txt`; Windows uses the official `zip`. The download
  is checksum-verified before extraction.

File associations are opt-in per user:

| Platform | Command | Result |
| --- | --- | --- |
| Linux | `bin/install-file-association.sh` | `~/.local/share/applications/dcplugin.desktop`, shared-mime-info entry, `xdg-mime` default |
| macOS | `bin/install-file-association-macos.sh` | `~/Applications/dcplugin.app` with a `CFBundleDocumentTypes` entry, registered with LaunchServices |
| Windows | `powershell -ExecutionPolicy Bypass -File bin\install-file-association.ps1` | `HKCU\Software\Classes\.dcplugin` and a `dcplugin.Package` open command |

Each script accepts `--uninstall` / `-Uninstall`.

## 6. Installer state

State is stored in `~/.config/dcplugin/state.json`:

```json
{
    "version": 1,
    "hosts": {
        "testcord": {
            "source": "/path/to/source",
            "lastBuildAt": "2026-12-01T18:55:39.942Z",
            "lastDeployAt": "2026-12-01T18:55:39.942Z",
            "packages": {
                "presencepal": {
                    "id": "presencepal",
                    "name": "PresencePal",
                    "pluginName": "PresencePal",
                    "version": "1.0.0",
                    "archive": "/home/me/.local/share/dcplugin/packages/presencepal-1.0.0.dcplugin",
                    "sha256": "<archive hash>",
                    "installedAt": "...",
                    "source": "/path/to/source",
                    "deploy": "asar",
                    "configDir": "/home/me/.config/TestCord"
                }
            }
        }
    }
}
```

The package archive is cached next to `state.json` under
`~/.local/share/dcplugin/packages/`. `repair` restores missing plugin folders
from this cache, rebuilds the host, and re-deploys.

## 7. Security model

- The local UI binds to `127.0.0.1` and requires a random per-run token in the
  URL and in the `X-Dcplugin-Token` header. Static assets are public to the
  local machine but contain no package data.
- Uploads are capped at 128 MiB, given a random name, and validated before any
  installation job is offered.
- Archive extraction rejects traversal, symlinks, absolute paths, duplicate
  names and oversized entries.
- Installation is refused without a valid integrity map unless the user
  explicitly opts into unverified code.
- Native code requires a second explicit opt-in.
- The CLI refuses to make changes in a non-interactive shell without `--yes`.
- No package data is uploaded anywhere. The installer only downloads mod source
  code and toolchain packages.

Nothing here sandboxes a plugin. Review the files before installing, especially
if the package contains `native.ts` or asks for `filesystem`/`native` access.

## 8. Known limitations

- Mod updates can overwrite the compiled bundle; run `repair` afterward.
- The installer currently rebuilds from source. A future format version may
  carry per-host prebuilt artifacts, but that would trade reviewability and
  cross-version safety for install speed.
- A dirty source tree cannot be pinned to an older commit without discarding
  local work.
- System-wide Flatpak installs may need a manual `flatpak override` with sudo.
- TestCord's release/update endpoints are currently unreliable; the installer
  does not depend on them for its own builds.
