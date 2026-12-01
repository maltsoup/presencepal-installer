# dcplugin launcher for Windows: finds (or downloads) Node, then runs the CLI.
# Double-clicking a .dcplugin file with this launcher opens the installer UI.

$ErrorActionPreference = "Stop"

$BinDir = Split-Path -Parent $PSCommandPath
$Root = Split-Path -Parent $BinDir
$Cli = Join-Path $Root "bin\dcplugin.mjs"
$DataDir = if ($env:DCPLUGIN_DATA_HOME) {
    $env:DCPLUGIN_DATA_HOME
} elseif ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "dcplugin"
} else {
    Join-Path $HOME ".local/share/dcplugin"
}
$NodeHome = Join-Path $DataDir "tools\node"

function Get-NodeMajor([string]$Path) {
    try {
        return [int](& $Path -p "process.versions.node.split('.')[0]" 2>$null)
    } catch {
        return 0
    }
}

function Find-Node {
    if ($env:DCPLUGIN_NODE -and (Test-Path $env:DCPLUGIN_NODE)) {
        $major = Get-NodeMajor $env:DCPLUGIN_NODE
        if ($major -ge 22) { return $env:DCPLUGIN_NODE }
    }

    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command -and (Get-NodeMajor $command.Source) -ge 22) {
        return $command.Source
    }

    if (Test-Path $NodeHome) {
        foreach ($candidate in Get-ChildItem -Path $NodeHome -Filter node.exe -Recurse -File -ErrorAction SilentlyContinue) {
            if ((Get-NodeMajor $candidate.FullName) -ge 22) { return $candidate.FullName }
        }
    }

    return $null
}

function Install-Node {
    $arch = switch ($env:PROCESSOR_ARCHITECTURE) {
        "ARM64" { "arm64" }
        "AMD64" { "x64" }
        default {
            Write-Error "Automatic Node.js setup is not supported on $env:PROCESSOR_ARCHITECTURE. Install Node.js 22 or newer."
            exit 1
        }
    }

    $base = "https://nodejs.org/dist/latest-v22.x"
    $suffix = "-win-$arch.zip"

    Write-Host "Node.js was not found. Downloading a private copy (about 30 MB)..." -ForegroundColor Cyan
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content -split "`n"
    $line = $sums | Where-Object { $_ -match [regex]::Escape($suffix) + '$' } | Select-Object -First 1
    if (-not $line) { throw "Could not find a Node.js win-$arch download." }
    $parts = $line.Trim() -split '\s+'
    $file = $parts[1]
    $expected = $parts[0]

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("dcplugin-node-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $zip = Join-Path $tmp $file
        Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile $zip
        $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
        if ($expected -and $actual -ne $expected.ToLowerInvariant()) {
            throw "The Node.js download failed its checksum. Try again."
        }
        New-Item -ItemType Directory -Path $NodeHome -Force | Out-Null
        Expand-Archive -Path $zip -DestinationPath $NodeHome -Force
    } finally {
        Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }

    $node = Get-ChildItem -Path $NodeHome -Filter node.exe -Recurse -File | Select-Object -First 1
    if (-not $node) { throw "Node.js extracted but node.exe was not found." }
    return $node.FullName
}

$node = Find-Node
if (-not $node) { $node = Install-Node }

$cliArgs = @()
if ($args.Count -gt 0 -and $args[0] -match '(?i)\.dcplugin$') {
    $cliArgs += "open"
}
$cliArgs += $args

& $node $Cli @cliArgs
exit $LASTEXITCODE
