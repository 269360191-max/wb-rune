#!/bin/zsh
set -euo pipefail
ROOT="${0:A:h}"
export PATH="$HOME/.cargo/bin:$PATH"
cd "$ROOT"
APP="${WB_RUNE_APP_PATH:-/Applications/WB Rune.app}"
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
if [[ "${WB_RUNE_UNIVERSAL:-0}" == 1 ]]; then
  cargo build --release --locked --target aarch64-apple-darwin
  cargo build --release --locked --target x86_64-apple-darwin
else
  cargo build --release --locked
fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp Info.plist "$APP/Contents/Info.plist"
if [[ "${WB_RUNE_UNIVERSAL:-0}" == 1 ]]; then
  /usr/bin/lipo -create \
    "$TARGET_DIR/aarch64-apple-darwin/release/wb-rune" \
    "$TARGET_DIR/x86_64-apple-darwin/release/wb-rune" \
    -output "$APP/Contents/MacOS/wb-rune"
else
  cp "$TARGET_DIR/release/wb-rune" "$APP/Contents/MacOS/wb-rune"
fi
mkdir -p "$APP/Contents/Resources/fonts"
cp Resources/fonts/InterVariable.ttf Resources/fonts/Inter-OFL.txt "$APP/Contents/Resources/fonts/"
cp LICENSE "$APP/Contents/Resources/"
if [ -f "$ROOT/Resources/AppIcon.icns" ]; then
    cp "$ROOT/Resources/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
    /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string AppIcon.icns" "$APP/Contents/Info.plist" 2>/dev/null || \
    /usr/libexec/PlistBuddy -c "Set :CFBundleIconFile AppIcon.icns" "$APP/Contents/Info.plist"
fi
codesign --force --sign - "$APP"
echo "built $APP"
