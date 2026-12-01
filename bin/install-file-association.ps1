# Register .dcplugin files with the dcplugin launcher for the current user.
# Usage: powershell -ExecutionPolicy Bypass -File bin\install-file-association.ps1 [-Uninstall]

param(
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$BinDir = Split-Path -Parent $PSCommandPath
$Launcher = Join-Path $BinDir "dcplugin.cmd"
$Extension = ".dcplugin"
$ProgId = "dcplugin.Package"

if ($Uninstall) {
    Remove-Item -Path "HKCU:\Software\Classes\$ProgId" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path "HKCU:\Software\Classes\$Extension" -Name "(default)" -ErrorAction SilentlyContinue
    Remove-Item -Path "HKCU:\Software\Classes\$Extension" -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "Removed the .dcplugin file association."
    exit 0
}

New-Item -Path "HKCU:\Software\Classes\$ProgId" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\$ProgId" -Name "(default)" -Value "dcplugin package"
New-Item -Path "HKCU:\Software\Classes\$ProgId\DefaultIcon" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\$ProgId\DefaultIcon" -Name "(default)" -Value "$Launcher,0"
New-Item -Path "HKCU:\Software\Classes\$ProgId\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\$ProgId\shell\open\command" -Name "(default)" -Value "`"$Launcher`" `"%1`""

New-Item -Path "HKCU:\Software\Classes\$Extension" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\$Extension" -Name "(default)" -Value $ProgId
New-ItemProperty -Path "HKCU:\Software\Classes\$Extension" -Name "Content Type" -Value "application/x-dcplugin" -PropertyType String -Force | Out-Null

Write-Host "Registered .dcplugin files with $Launcher"
Write-Host "You can now double-click a .dcplugin file."
