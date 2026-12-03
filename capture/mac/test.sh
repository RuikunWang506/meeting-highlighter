#!/bin/sh
# Runs `swift test`. With only the Command Line Tools installed (no Xcode),
# Swift Testing lives in a folder SwiftPM doesn't search, so add it.
set -e
cd "$(dirname "$0")"
FW=/Library/Developer/CommandLineTools/Library/Developer/Frameworks
LIB=/Library/Developer/CommandLineTools/Library/Developer/usr/lib
if [ -d "$FW/Testing.framework" ]; then
  exec swift test -Xswiftc -F -Xswiftc "$FW" -Xlinker -F -Xlinker "$FW" \
    -Xlinker -rpath -Xlinker "$FW" -Xlinker -rpath -Xlinker "$LIB" "$@"
fi
exec swift test "$@"
