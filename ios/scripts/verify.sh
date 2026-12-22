#!/usr/bin/env bash
set -euo pipefail

IOS_DIR=$(cd "$(dirname "$0")/.." && pwd)

echo "==> 1/3 Running NexusCore unit & live task-relay E2E tests..."
(cd "$IOS_DIR/NexusCore" && swift test)

echo "==> 2/3 Verifying Xcode project plist..."
plutil -lint "$IOS_DIR/NexusMobile/NexusMobile.xcodeproj/project.pbxproj"

echo "==> 3/3 Compiling NexusCore & NexusMobile for arm64-apple-ios17.0..."
TMPDIR_IOS=$(mktemp -d)
trap 'rm -rf "$TMPDIR_IOS"' EXIT
SDK=$(xcrun --sdk iphoneos --show-sdk-path)

xcrun --sdk iphoneos swiftc \
  -target arm64-apple-ios17.0 \
  -sdk "$SDK" \
  -whole-module-optimization \
  -module-name NexusCore \
  -emit-module -emit-module-path "$TMPDIR_IOS/NexusCore.swiftmodule" \
  -emit-object -o "$TMPDIR_IOS/NexusCore.o" \
  -parse-as-library \
  "$IOS_DIR"/NexusCore/Sources/NexusCore/*.swift

xcrun --sdk iphoneos swiftc \
  -target arm64-apple-ios17.0 \
  -sdk "$SDK" \
  -whole-module-optimization \
  -I "$TMPDIR_IOS" \
  -module-name NexusMobile \
  -emit-object -o "$TMPDIR_IOS/NexusMobile.o" \
  -parse-as-library \
  "$IOS_DIR"/NexusMobile/NexusMobile/*.swift \
  "$IOS_DIR"/NexusMobile/NexusMobile/Views/*.swift

echo "ALL iOS CHECKS PASSED!"
