import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diskUseAgeText,
  diskUseBytesText,
  diskUseSizeText,
  diskUseTotalText,
} from "../../src/operator/workspace-disk-use.js";

test("disk-use sizes read in decimal bytes, KB, MB and GB", () => {
  assert.equal(diskUseBytesText(0), "0 B");
  assert.equal(diskUseBytesText(999), "999 B");
  assert.equal(diskUseBytesText(1_000), "1.0 KB");
  assert.equal(diskUseBytesText(999_999), "1000.0 KB");
  assert.equal(diskUseBytesText(1_000_000), "1.0 MB");
  assert.equal(diskUseBytesText(999_999_999), "1000.0 MB");
  assert.equal(diskUseBytesText(1_000_000_000), "1.0 GB");
  assert.equal(diskUseBytesText(23_040_000_000), "23.0 GB");
  assert.equal(
    diskUseSizeText({ state: "measured", bytes: 1_200_000_000 }),
    "1.2 GB",
  );
  assert.equal(diskUseSizeText({ state: "measuring" }), "Measuring…");
  assert.equal(diskUseSizeText({ state: "unknown" }), "Unknown");
});

test("disk-use age counts from the last ended turn", () => {
  const now = 10 * 86_400_000;
  assert.equal(diskUseAgeText(null, now), "No ended turn");
  assert.equal(diskUseAgeText(now - 30_000, now), "Under a minute ago");
  assert.equal(diskUseAgeText(now - 60_000, now), "1 minute ago");
  assert.equal(diskUseAgeText(now - 59 * 60_000, now), "59 minutes ago");
  assert.equal(diskUseAgeText(now - 3_600_000, now), "1 hour ago");
  assert.equal(diskUseAgeText(now - 47 * 3_600_000, now), "47 hours ago");
  assert.equal(diskUseAgeText(now - 2 * 86_400_000, now), "2 days ago");
  assert.equal(diskUseAgeText(now + 5_000, now), "Under a minute ago");
});

test("the disk-use total names the workspaces it leaves out", () => {
  const total = (unknown: number, measuring: number) =>
    diskUseTotalText({ bytes: 23_000_000_000, unknown, measuring });
  assert.equal(total(0, 0), "Total 23.0 GB");
  assert.equal(
    total(1, 0),
    "Total 23.0 GB, excluding 1 workspace that could not be measured",
  );
  assert.equal(
    total(2, 0),
    "Total 23.0 GB, excluding 2 workspaces that could not be measured",
  );
  assert.equal(
    total(0, 1),
    "Total 23.0 GB, excluding 1 workspace still measuring",
  );
  assert.equal(
    total(0, 3),
    "Total 23.0 GB, excluding 3 workspaces still measuring",
  );
  assert.equal(
    total(1, 2),
    "Total 23.0 GB, excluding 1 workspace that could not be measured and 2 still measuring",
  );
});
