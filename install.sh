#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="ai-usage@abrar.dev"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions"
TARGET="$EXT_DIR/$UUID"

echo "Compiling GSettings schemas..."
glib-compile-schemas "$PROJECT_DIR/schemas"

mkdir -p "$EXT_DIR"
if [ -L "$TARGET" ] || [ -e "$TARGET" ]; then
    rm -rf "$TARGET"
fi
ln -s "$PROJECT_DIR" "$TARGET"

echo "Installed symlink: $TARGET -> $PROJECT_DIR"
echo "Checking extension registration..."
gnome-extensions info "$UUID" || true
