#!/bin/sh
# Register .dcplugin files with a dcplugin.app wrapper for the current user.
# Usage: bin/install-file-association-macos.sh [--uninstall]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LAUNCHER="$ROOT/bin/dcplugin"
APP_DIR="$HOME/Applications/dcplugin.app"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if [ "$(uname -s)" != "Darwin" ]; then
    printf 'This script is for macOS. On Linux use install-file-association.sh; on Windows use install-file-association.ps1.\n' >&2
    exit 1
fi

if [ "${1:-}" = "--uninstall" ]; then
    rm -rf "$APP_DIR"
    [ -x "$LSREGISTER" ] && "$LSREGISTER" -u "$APP_DIR" >/dev/null 2>&1 || true
    printf 'Removed %s\n' "$APP_DIR"
    exit 0
fi

chmod +x "$LAUNCHER"
mkdir -p "$APP_DIR/Contents/MacOS"

cat > "$APP_DIR/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>dcplugin</string>
  <key>CFBundleDisplayName</key>
  <string>dcplugin</string>
  <key>CFBundleIdentifier</key>
  <string>local.dcplugin.launcher</string>
  <key>CFBundleExecutable</key>
  <string>dcplugin</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>11.0</string>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>Discord client mod plugin package</string>
      <key>CFBundleTypeRole</key>
      <string>Viewer</string>
      <key>LSHandlerRank</key>
      <string>Owner</string>
      <key>CFBundleTypeExtensions</key>
      <array>
        <string>dcplugin</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
EOF

cat > "$APP_DIR/Contents/MacOS/dcplugin" <<EOF
#!/bin/sh
exec "$LAUNCHER" "\$@"
EOF
chmod +x "$APP_DIR/Contents/MacOS/dcplugin"

if [ -x "$LSREGISTER" ]; then
    "$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || true
fi

printf 'Created %s and registered it for .dcplugin files.\n' "$APP_DIR"
