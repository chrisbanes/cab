/**
 * A local time as a list shows it for scanning: the time alone on `now`'s date, the day and
 * short month earlier in the same year ("12 Dec"), and the year as well in any other year.
 * A 12-hour clock has no leading zero on the hour; a 24-hour one keeps it.
 */
export function shortDate(
  at: number,
  now: number,
  locales?: Intl.LocalesArgument,
): string {
  const date = new Date(at);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) {
    // A 24-hour clock keeps its leading zero (08:41); a 12-hour one drops it (8:41 AM).
    const hour12 = new Intl.DateTimeFormat(locales, {
      hour: "numeric",
    }).resolvedOptions().hour12;
    return date.toLocaleTimeString(locales, {
      hour: hour12 ? "numeric" : "2-digit",
      minute: "2-digit",
    });
  }
  return date.toLocaleDateString(locales, {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }),
  });
}

/** The full local date and time behind a short one, for its `title`. */
export function fullDate(at: number, locales?: Intl.LocalesArgument): string {
  return new Date(at).toLocaleString(locales, {
    dateStyle: "long",
    timeStyle: "short",
  });
}
