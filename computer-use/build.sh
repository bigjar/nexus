#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$(uname -s)" != Darwin ]; then
  echo 'Computer use helper requires macOS 14 or newer.' >&2
  exit 1
fi
bundle="$root/bin/NEXUS Computer Use.app"
mkdir -p "$bundle/Contents/MacOS"
xcrun swiftc -swift-version 5 -parse-as-library -O \
  -target "$(uname -m)-apple-macosx14.0" \
  -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit \
  "$root/src/ComputerUse.swift" "$root/src/Input.swift" "$root/src/VirtualCursor.swift" "$root/src/Permissions.swift" "$root/src/HistoryObserver.swift" -o "$bundle/Contents/MacOS/nexus-computer-use"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>NEXUS Computer Use</string>
<key>CFBundleDisplayName</key><string>NEXUS Computer Use</string>
<key>CFBundleIdentifier</key><string>com.nexus.workbench.computer-use</string>
<key>CFBundleExecutable</key><string>nexus-computer-use</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
<key>NSAccessibilityUsageDescription</key><string>Allow approved actions in the application window selected for your task.</string>
<key>NSScreenCaptureUsageDescription</key><string>Read the application window selected for your task as screenshot evidence.</string>
</dict></plist>
PLIST
sign_id="${WORKBENCH_SIGN_IDENTITY:--}"
if [ "$sign_id" = "auto" ]; then
  sign_id=$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '!/CSSMERR_|REVOKED|EXPIRED/ && /Developer ID Application:/{if (!dist) dist=$2} !/CSSMERR_|REVOKED|EXPIRED/ && /Apple Development:/{if (!dev) dev=$2} END{if (dist) print dist; else if (dev) print dev}')
  [ -n "$sign_id" ] || sign_id="-"
fi
if [ "$sign_id" = "-" ]; then
  codesign --force --sign - --identifier com.nexus.workbench.computer-use "$bundle" >&2
else
  case "$sign_id" in
    "Developer ID Application:"*) codesign --force --options runtime --timestamp --sign "$sign_id" --identifier com.nexus.workbench.computer-use "$bundle" >&2 ;;
    *) codesign --force --options runtime --timestamp=none --sign "$sign_id" --identifier com.nexus.workbench.computer-use "$bundle" >&2 ;;
  esac
fi
ln -sf 'NEXUS Computer Use.app/Contents/MacOS/nexus-computer-use' "$root/bin/nexus-computer-use"
