#!/bin/bash
# Generates mac/Cab.xcodeproj from mac/project.yml.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if ! command -v xcodegen >/dev/null; then
  echo "XcodeGen is required; install it with: brew install xcodegen" >&2
  exit 1
fi
exec xcodegen generate --quiet --spec project.yml --project .
