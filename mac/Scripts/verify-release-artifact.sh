#!/bin/bash
# Checks a release DMG: notarized and stapled, and holding cab.app at this version, for Apple
# silicon, signed with Developer ID under the Hardened Runtime and accepted by Gatekeeper.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <version> <dmg-path>" >&2
  exit 64
fi

version="$1"
dmg_path="$2"
mounted_volume=""

cleanup() {
  if [[ -n "$mounted_volume" ]]; then
    hdiutil detach "$mounted_volume" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

[[ -f "$dmg_path" ]] || { echo "DMG is missing: $dmg_path" >&2; exit 1; }
hdiutil verify "$dmg_path"
xcrun stapler validate "$dmg_path"

mounted_volume="$(hdiutil attach -readonly -nobrowse "$dmg_path" | awk -F '\t' '/\/Volumes\// { print $NF; exit }')"
[[ -n "$mounted_volume" && -d "$mounted_volume" ]] || {
  echo "Unable to mount the cab DMG" >&2
  exit 1
}

app_path="$mounted_volume/cab.app"
app_executable="$app_path/Contents/MacOS/cab"
[[ -x "$app_executable" ]] || { echo "Mounted DMG is missing cab.app" >&2; exit 1; }

packaged_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app_path/Contents/Info.plist")"
[[ "$packaged_version" == "$version" ]] || {
  echo "Expected app version $version, found $packaged_version" >&2
  exit 1
}
architectures="$(lipo -archs "$app_executable")"
[[ "$architectures" == arm64 ]] || {
  echo "Expected an arm64 binary, found: $architectures" >&2
  exit 1
}

codesign --verify --deep --strict --verbose=2 "$app_path"
signature="$(codesign --display --verbose=4 "$app_path" 2>&1)"
for expected in '^Identifier=dev\.chrisbanes\.cab$' 'flags=.*runtime' \
  '^Authority=Developer ID Application: ' '^Timestamp='; do
  grep -E "$expected" <<<"$signature" >/dev/null || {
    echo "The app's signature lacks: $expected" >&2
    exit 1
  }
done
spctl --assess --type execute --verbose=4 "$app_path"

echo "cab release artifact verification passed"
