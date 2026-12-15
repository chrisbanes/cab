import assert from "node:assert/strict";
import { test } from "node:test";
import { elapsedLabel } from "../web/src/run-presentation.js";

test("a run's elapsed time reads in seconds, then minutes and seconds, then hours and minutes", () => {
  const start = Date.parse("2026-12-14T09:00:00Z");
  const after = (ms: number) => elapsedLabel(start, start + ms);
  assert.equal(after(0), "0s");
  assert.equal(after(59_999), "59s");
  assert.equal(after(65_000), "1m 05s");
  assert.equal(after(59 * 60_000 + 59_000), "59m 59s");
  assert.equal(after(62 * 60_000), "1h 02m");
  assert.equal(after(26 * 3_600_000), "26h 00m");
  // A client clock behind the server's never shows negative time.
  assert.equal(after(-5_000), "0s");
});
