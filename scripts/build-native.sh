#!/bin/sh
# Compiles Sidekick's macOS native helpers (adapted from FrigadeHQ/yogurt, MIT License)
# into native/bin/ using xcrun swiftc with embedded Info.plist for permission prompts.
set -e
[ "$(uname)" = "Darwin" ] || exit 0
cd "$(dirname "$0")/.."
mkdir -p native/bin

ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  TARGET="arm64-apple-macos14.4"
else
  TARGET="x86_64-apple-macos14.4"
fi

for name in sidekick-audio sidekick-mac; do
  src="native/$name/main.swift"
  plist="native/$name/Info.plist"
  out="native/bin/$name"
  if [ -f "$out" ] && [ "$out" -nt "$src" ] && [ "$out" -nt "$plist" ]; then
    echo "$name is up to date"
    continue
  fi
  xcrun swiftc -O -target "$TARGET" "$src" -o "$out" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$plist"
  chmod 755 "$out"
  echo "built $out"
done
