import {
  type ScheduleDay,
  type ScheduleTiming,
  scheduleDays,
} from "../core/schedules.js";

const weekdays: ScheduleDay[] = ["mon", "tue", "wed", "thu", "fri"];
/** Monday first, as the operator reads a week. */
export const scheduleWeek: ScheduleDay[] = [...weekdays, "sat", "sun"];
const dayLabel = (day: ScheduleDay) =>
  day.charAt(0).toUpperCase() + day.slice(1);

/** "07:30 every day", "08:00 on weekdays" or "09:15 on Mon, Thu", with the time zone. */
export function scheduleTimingLabel(timing: ScheduleTiming): string {
  const days = scheduleWeek.filter((d) => timing.days.includes(d));
  const when =
    days.length === 7
      ? "every day"
      : days.length === 5 && weekdays.every((d) => days.includes(d))
        ? "on weekdays"
        : `on ${days.map(dayLabel).join(", ")}`;
  return `${timing.time} ${when} (${timing.timeZone})`;
}

/**
 * Days as written on the command line: `daily`, `weekdays`, or a comma-separated list such as
 * `mon,wed,fri`. Undefined when the text is not one of these.
 */
export function parseScheduleDays(text: string): ScheduleDay[] | undefined {
  const value = text.trim().toLowerCase();
  if (value === "daily") return [...scheduleWeek];
  if (value === "weekdays") return [...weekdays];
  const days = value.split(",").map((d) => d.trim());
  if (
    !days.length ||
    new Set(days).size !== days.length ||
    !days.every((d) => (scheduleDays as readonly string[]).includes(d))
  )
    return undefined;
  return scheduleWeek.filter((d) => days.includes(d));
}
