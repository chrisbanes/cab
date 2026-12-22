import assert from "node:assert/strict";
import { test } from "node:test";
import { fullDate, shortDate } from "../web/src/date-presentation.js";

// ICU may put a narrow no-break space before AM and PM.
const plain = (text: string) => text.replace(/\s/g, " ");
const now = new Date(2026, 11, 22, 21, 0).getTime();

test("a time today shows only the time, with no leading zero on a 12-hour hour", () => {
  const at = new Date(2026, 11, 22, 8, 41, 27).getTime();
  assert.equal(plain(shortDate(at, now, "en-US")), "8:41 AM");
  assert.equal(shortDate(at, now, "en-GB"), "08:41");
});

test("an earlier day this year shows its day and short month", () => {
  const at = new Date(2026, 11, 12, 20, 41).getTime();
  assert.equal(shortDate(at, now, "en-GB"), "12 Dec");
  assert.equal(shortDate(at, now, "en-US"), "Dec 12");
});

test("a day in another year shows its year too", () => {
  const at = new Date(2025, 11, 12, 20, 41).getTime();
  assert.equal(shortDate(at, now, "en-GB"), "12 Dec 2025");
});

test("the full date and time stay available", () => {
  const at = new Date(2026, 11, 12, 20, 41).getTime();
  assert.equal(plain(fullDate(at, "en-US")), "December 12, 2026 at 8:41 PM");
});
