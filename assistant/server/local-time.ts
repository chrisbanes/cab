const day = 24 * 60 * 60_000;

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at `at`, in milliseconds. */
export function offsetAt(at: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    zoneFormats.set(timeZone, format);
  }
  const part = (type: string) =>
    Number(format.formatToParts(at).find((p) => p.type === type)?.value);
  const second = Math.floor(at / 1000) * 1000;
  return (
    Date.UTC(
      part("year"),
      part("month") - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    ) - second
  );
}

/**
 * The instant a daily watch's slot falls on for the local date `date` (as a UTC midnight):
 * `time` on that date in `timeZone`. On a day that repeats the time, its first occurrence; on
 * one that skips it, the next valid local minute, which is the transition itself.
 */
export function dailySlot(
  date: number,
  time: string,
  timeZone: string,
): number {
  const [hours, minutes] = time.split(":").map(Number);
  // The wall time read as if it were UTC; each offset in force near it gives one candidate.
  const wall = date + (hours! * 60 + minutes!) * 60_000;
  const candidates = [
    ...new Set([
      offsetAt(wall - day, timeZone),
      offsetAt(wall + day, timeZone),
    ]),
  ]
    .map((offset) => wall - offset)
    .sort((a, b) => a - b);
  const valid = candidates.find((at) => at + offsetAt(at, timeZone) === wall);
  if (valid !== undefined) return valid;
  // Skipped: the offset changes between the two candidates; find the first instant after it.
  let before = candidates[0]!,
    after = candidates.at(-1)!;
  const offset = offsetAt(before, timeZone);
  while (after - before > 1) {
    const mid = before + Math.floor((after - before) / 2);
    if (offsetAt(mid, timeZone) === offset) before = mid;
    else after = mid;
  }
  return after;
}
