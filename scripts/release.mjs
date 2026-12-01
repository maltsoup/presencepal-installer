#!/usr/bin/env node
/**
 * Build the friend-facing release ZIP from the source tree.
 *
 * Output:
 *   dist/presencepal-<pluginVersion>.dcplugin
 *   dist/dcplugin-<installerVersion>.zip
 *   dist/SHA256SUMS
 *
 * The ZIP contains the installer, the package, a short START-HERE guide, a
 * one-click Windows launcher, and the plugin source for review.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createZip } from "../src/zip.mjs";
import { packDirectory } from "../src/package.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const dist = join(root, "dist");

const installer = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const plugin = JSON.parse(await readFile(join(root, "examples", "presencepal", "plugin.json"), "utf8"));

const stageName = `dcplugin-${installer.version}`;
const stageRoot = join(dist, "release-stage");
const stage = join(stageRoot, stageName);
const pluginFile = `presencepal-${plugin.version}.dcplugin`;
const zipFile = `${stageName}.zip`;
const releaseDate = process.env.SOURCE_DATE_EPOCH
    ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000)
    : new Date(Date.UTC(2026, 11, 1));

await rm(stageRoot, { recursive: true, force: true });
await mkdir(stage, { recursive: true });

await packDirectory(join(root, "examples", "presencepal"), join(dist, pluginFile), { date: releaseDate });

for (const entry of ["bin", "src", "ui", "examples"]) {
    await cp(join(root, entry), join(stage, "dcplugin", entry), { recursive: true });
}
for (const file of ["LICENSE", "NOTICE", "README.md", "SECURITY.md", "SPEC.md", "package.json"]) {
    await cp(join(root, file), join(stage, "dcplugin", file));
}
await cp(join(dist, pluginFile), join(stage, pluginFile));

const startHere = `PresencePal + dcplugin
======================

What this is
------------
PresencePal lets you show any game Discord can detect, including mobile games,
as your Discord activity. dcplugin installs it into the Discord client mod you
already use: Vencord, Equicord, TestCord or MallCord.

Before you start
----------------
* Close Discord completely. On Windows, quit it from the tray too.
* The first install compiles your client mod, so allow about 10 minutes and a
  few hundred MB of free disk space.
* A .dcplugin contains executable code. Only install packages from people you
  trust. Client mods also carry a Discord account risk.

Windows (easiest)
-----------------
1. Extract this entire zip. Do not run the installer from inside the zip.
2. Double-click "Install PresencePal.cmd".
   If Windows SmartScreen says it protected your PC, click "More info", then
   "Run anyway". The script is plain text and is included in this zip.
3. Read the package review, choose your mod, and click Rebuild & install.
4. Start Discord.

If Node.js 22 or newer is not installed, the launcher downloads a private copy
on first run. No administrator rights are needed.

Optional: to make future .dcplugin files open on double-click, run this once in
PowerShell:
    powershell -ExecutionPolicy Bypass -File dcplugin\\bin\\install-file-association.ps1

macOS
-----
1. Double-click "Install PresencePal.command".
   If macOS blocks it, right-click it, choose Open, then confirm.
2. Read the package review, choose your mod, and click Rebuild & install.

Optional file association:
    dcplugin/bin/install-file-association-macos.sh

Linux
-----
1. Run:
       dcplugin/bin/install-file-association.sh
2. Double-click ${pluginFile}.
   Or run:
       dcplugin/bin/dcplugin ${pluginFile}
3. Read the package review, choose your mod, and click Rebuild & install.

If the launcher is not executable after extraction, run:
    sh dcplugin/bin/dcplugin ${pluginFile}

Managing the install
--------------------
    dcplugin/bin/dcplugin list
    dcplugin/bin/dcplugin repair
    dcplugin/bin/dcplugin remove presencepal

On Windows use dcplugin\\bin\\dcplugin.cmd in place of dcplugin/bin/dcplugin.

If a mod update replaces its build, run "repair" to put PresencePal back.

The SHA-256 of ${pluginFile} is in SHA256SUMS.txt.
Read dcplugin/README.md for details and dcplugin/SPEC.md for the package format.
`;
await writeFile(join(stage, "START-HERE.txt"), startHere);

const windowsInstaller = `@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title PresencePal installer

if not exist "${pluginFile}" (
    echo Could not find ${pluginFile} next to this file.
    echo Extract the whole zip first, then run this again.
    pause
    exit /b 1
)

if not exist "dcplugin\\bin\\dcplugin.cmd" (
    echo The dcplugin folder is missing.
    echo Extract the whole zip first, then run this again.
    pause
    exit /b 1
)

echo Starting the PresencePal installer...
echo A browser window will open. Review the package, choose your mod,
echo then click "Rebuild ^& install".
echo.
call "dcplugin\\bin\\dcplugin.cmd" "${pluginFile}"
set "CODE=%ERRORLEVEL%"

if not "%CODE%"=="0" (
    echo.
    echo The installer stopped with exit code %CODE%.
    pause
)
exit /b %CODE%
`;
await writeFile(join(stage, "Install PresencePal.cmd"), windowsInstaller.replace(/\n/g, "\r\n"));

const macInstaller = `#!/bin/sh
# Double-clickable macOS launcher. The package must sit next to this file.
cd "$(dirname "$0")" || exit 1
exec ./dcplugin/bin/dcplugin "${pluginFile}"
`;
await writeFile(join(stage, "Install PresencePal.command"), macInstaller);

const packageHash = createHash("sha256").update(await readFile(join(dist, pluginFile))).digest("hex");
await writeFile(join(stage, "SHA256SUMS.txt"), `${packageHash}  ${pluginFile}\n`);

const modeFor = rel =>
    rel.split("/").includes("bin") || /\.(sh|command)$/.test(rel) || rel.endsWith("Install PresencePal.cmd")
        ? 0o100755
        : 0o100644;

async function collect(dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...(await collect(full)));
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

const zipEntries = [];
for (const file of await collect(stage)) {
    const rel = relative(stageRoot, file).split("\\").join("/");
    zipEntries.push({
        name: rel,
        data: await readFile(file),
        mode: modeFor(rel)
    });
}

const zip = createZip(zipEntries, { date: releaseDate });
await writeFile(join(dist, zipFile), zip);

const zipHash = createHash("sha256").update(zip).digest("hex");
await writeFile(join(dist, "SHA256SUMS"), `${packageHash}  ${pluginFile}\n${zipHash}  ${zipFile}\n`);

console.log(`Wrote ${join(dist, pluginFile)}`);
console.log(`Wrote ${join(dist, zipFile)} (${zipEntries.length} files, ${(zip.length / 1024).toFixed(1)} KB)`);
console.log(`SHA-256 ${packageHash}`);
console.log(`SHA-256 ${zipHash}`);
