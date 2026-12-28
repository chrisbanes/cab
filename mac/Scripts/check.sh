#!/bin/bash
# Builds the Mac app and runs its tests. The app is left in mac/.build/Build/Products/Debug.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
Scripts/generate-xcode-project.sh
exec xcodebuild -project Cab.xcodeproj -scheme Cab -configuration Debug \
  -destination 'platform=macOS,arch=arm64' -derivedDataPath .build -quiet test
