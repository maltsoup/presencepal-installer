#!/bin/sh
# Register .dcplugin files with the dcplugin launcher for the current user.
# Usage: bin/install-file-association.sh [--uninstall]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LAUNCHER="$ROOT/bin/dcplugin"
APPS_DIR=${XDG_DATA_HOME:-$HOME/.local/share}/applications
MIME_DIR=${XDG_DATA_HOME:-$HOME/.local/share}/mime
DESKTOP="$APPS_DIR/dcplugin.desktop"
MIME_FILE="$MIME_DIR/packages/dcplugin.xml"

refresh() {
    if command -v update-mime-database >/dev/null 2>&1; then
        update-mime-database "$MIME_DIR" >/dev/null 2>&1 || true
    fi
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
    fi
}

if [ "${1:-}" = "--uninstall" ]; then
    rm -f "$DESKTOP" "$MIME_FILE"
    refresh
    if command -v xdg-mime >/dev/null 2>&1; then
        xdg-mime default "" application/x-dcplugin >/dev/null 2>&1 || true
    fi
    printf 'Removed the .dcplugin file association.\n'
    exit 0
fi

chmod +x "$LAUNCHER"
mkdir -p "$APPS_DIR" "$MIME_DIR/packages"

escaped_launcher=$(printf '%s' "$LAUNCHER" | sed 's/\\/\\\\/g; s/"/\\"/g')

cat > "$DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=dcplugin
Comment=Install .dcplugin packages into Discord client mods
Exec="$escaped_launcher" %f
Terminal=true
Categories=Utility;
MimeType=application/x-dcplugin;
EOF

cat > "$MIME_FILE" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/x-dcplugin">
    <comment>Discord client mod plugin package</comment>
    <comment xml:lang="en">Discord client mod plugin package</comment>
    <glob pattern="*.dcplugin"/>
    <magic priority="50">
      <match type="string" value="PK" offset="0"/>
    </magic>
  </mime-type>
</mime-info>
EOF

refresh

if command -v xdg-mime >/dev/null 2>&1; then
    if xdg-mime default dcplugin.desktop application/x-dcplugin 2>/dev/null; then
        printf 'Registered .dcplugin files for %s\n' "$LAUNCHER"
    else
        printf 'Wrote %s. Set dcplugin as the default handler for application/x-dcplugin in your file manager.\n' "$DESKTOP"
    fi
else
    printf 'Wrote %s. xdg-mime was not found; set dcplugin as the default handler in your file manager.\n' "$DESKTOP"
fi
