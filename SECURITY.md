# Security

A `.dcplugin` package is executable code. It runs with the same privileges as
Discord and its client mod, and it can read or change anything your Discord
client can. Only install packages whose source you have reviewed and whose
author you trust.

## What dcplugin does to reduce risk

- The package is a plain ZIP so it can be inspected with normal archive tools.
- `plugin.json` lists every payload file and its SHA-256 hash.
- The installer rejects path traversal, symlinks, duplicate names, oversized
  entries, malformed manifests and mismatched hashes.
- Packages without an integrity map are refused unless the user explicitly
  opts in.
- Native code needs a second explicit opt-in.
- The local UI listens on `127.0.0.1` and requires a random per-run token.
- The CLI asks for confirmation before changing files.

These checks protect the installer's own file handling. They do not sandbox the
plugin after Discord loads it.

## Reporting a problem

Open a private security advisory on this repository, or contact the maintainer
through GitHub. Do not publish a working exploit before there is a fix.

## Client-mod risk

Third-party Discord client mods can violate Discord's Terms of Service and put
an account at risk. That risk exists with or without dcplugin.
