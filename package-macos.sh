#!/bin/zsh
set -euo pipefail
ROOT="${0:A:h}"
cd "$ROOT"

dist="${WB_RUNE_DIST:-$ROOT/dist}"
stage=$(mktemp -d "${TMPDIR:-/tmp}/wb-rune-package.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
app="$stage/WB Rune.app"
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' Info.plist)
archive="WB-Rune-${version}-macOS-universal.zip"

# Cargo separates encoded flags with a unit separator so paths with spaces
# stay intact. Remap personal build paths before bundling the executable.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$ROOT=/src/wb-rune"$'\x1f'"--remap-path-prefix=$HOME=/build-home"
export MACOSX_DEPLOYMENT_TARGET=13.0
WB_RUNE_APP_PATH="$app" WB_RUNE_UNIVERSAL=1 ./build-app.sh
/usr/bin/codesign --verify --strict "$app"
architectures=$(/usr/bin/lipo -archs "$app/Contents/MacOS/wb-rune")
[[ " $architectures " == *" arm64 "* && " $architectures " == *" x86_64 "* ]]

mkdir -p "$dist"
/usr/bin/ditto -c -k --norsrc --noextattr --keepParent "$app" "$stage/$archive"
/bin/mv -f "$stage/$archive" "$dist/$archive"
cd "$dist"
/usr/bin/shasum -a 256 "$archive" > "$archive.sha256"
printf 'Created %s\n' "$dist/$archive"
