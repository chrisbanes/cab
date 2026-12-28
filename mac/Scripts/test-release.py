#!/usr/bin/env python3
"""Checks what the Mac release would publish, without credentials or a release."""

from pathlib import Path
import re
import subprocess

MAC = Path(__file__).resolve().parents[1]
WORKFLOWS = MAC.parent / ".github" / "workflows"
RELEASE = (WORKFLOWS / "mac-release.yml").read_text(encoding="utf-8")
FASTFILE = (MAC / "fastlane" / "Fastfile").read_text(encoding="utf-8")
TAP = (MAC / "fastlane" / "homebrew_tap.rb").read_text(encoding="utf-8")
VERIFIER = (MAC / "Scripts" / "verify-release-artifact.sh").read_text(encoding="utf-8")


def in_order(text, *markers):
    positions = [text.index(marker) for marker in markers]
    assert positions == sorted(positions), markers


# Only a person starts it, on main, with a 0.x.y version checked before anything else.
triggers = RELEASE[RELEASE.index("\non:\n") : RELEASE.index("\npermissions:")]
assert re.findall(r"^  (\w+):", triggers, re.M) == ["workflow_dispatch"]
assert "if: ${{ github.ref == 'refs/heads/main' }}" in RELEASE
in_order(
    RELEASE,
    r'[[ "$VERSION" =~ ^0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]',
    "actions/checkout",
    "mac/Scripts/check.sh",
    "mac/Scripts/test-release.py",
    "secrets.APPLE_CERTIFICATE }}",
    "bundle exec fastlane mac release",
)
# No other workflow can sign or push to the tap.
for workflow in WORKFLOWS.glob("*.yml"):
    if workflow.name != "mac-release.yml":
        text = workflow.read_text(encoding="utf-8")
        assert "HOMEBREW_TAP_TOKEN" not in text and "APPLE_" not in text, workflow.name

# Its tag never starts the npm release, which takes `v*`.
assert 'tag = "mac-v#{version}"' in FASTFILE
assert 'tags: ["v*"]' in (WORKFLOWS / "release.yml").read_text(encoding="utf-8")

# Signed, then notarized, then verified; a draft until the DMG is downloaded and verified again.
in_order(
    FASTFILE,
    '"--options", "runtime", "--timestamp", "--sign"',
    "notarize(package: dmg_path",
    'script("verify-release-artifact.sh"), version, dmg_path',
    "lane :release",
    "is_draft: true",
    'script("verify-release-artifact.sh"), version, downloaded_dmg',
    "update_homebrew_tap(",
    "draft: false",
)
for check in ("codesign --verify --deep --strict", "stapler validate", "spctl --assess"):
    assert check in VERIFIER, check

# A retry keeps a whole DMG and replaces one whose upload broke off.
assert 'asset.fetch("name") == asset_name && asset["state"] == "uploaded"' in FASTFILE
assert 'built_dmg, "--clobber", "--repo", REPOSITORY) unless built_dmg.nil?' in FASTFILE

# Published once audited; pushed to the tap once installed with its quarantine.
in_order(
    TAP,
    '"brew", "trust", "--cask", CASK',
    '"brew", "audit", "--cask", "--strict"',
    "publish_release.call",
    '"brew", "install", "--cask"',
    '"com.apple.quarantine"',
    '"spctl", "--assess"',
    "unless changed_paths == CASK_FILE",
    '"push", "origin", "HEAD:main"',
)
assert "no-quarantine" not in TAP

cask = subprocess.run(
    [
        "ruby",
        "-r",
        str(MAC / "fastlane" / "homebrew_tap.rb"),
        "-e",
        'print homebrew_cask(version: "0.1.2", checksum: "0" * 64)',
    ],
    check=True,
    capture_output=True,
    text=True,
).stdout
for line in (
    'version "0.1.2"',
    f'sha256 "{"0" * 64}"',
    'url "https://github.com/chrisbanes/cab/releases/download/mac-v#{version}/cab-#{version}-arm64.dmg"',
    "depends_on arch: :arm64",
    'app "cab.app"',
):
    assert f"  {line}\n" in cask, line
# Uninstalling quits the app and removes it, and leaves the service and its data alone.
assert re.findall(r"^\s*(uninstall\b.*)$", cask, re.M) == ['uninstall quit: "dev.chrisbanes.cab"']
for stanza in ("launchctl", "zap", "delete", "trash", "script", "pkgutil", "postflight", "preflight"):
    assert not re.search(rf"\b{stanza}\b", cask), stanza

print("cab for Mac release contract passed")
