export const INTERVAL_MS = 4 * 60 * 60 * 1000;
export const SCHEDULE_MINUTE = 2;
export const DISPLAY_TIME_ZONE = "Asia/Tbilisi";

// Next run of the UTC schedule (minute 2 of every fourth hour) strictly after `now`.
export function nextScheduledRun(now: Date): Date {
  const offset = SCHEDULE_MINUTE * 60 * 1000;
  const slot = Math.floor((now.getTime() - offset) / INTERVAL_MS) + 1;
  return new Date(slot * INTERVAL_MS + offset);
}

const dateTimeFormat = new Intl.DateTimeFormat("ka-GE", {
  timeZone: DISPLAY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const shortFormat = new Intl.DateTimeFormat("ka-GE", {
  timeZone: DISPLAY_TIME_ZONE,
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Renders a stored UTC instant in Asia/Tbilisi. */
export function formatTbilisi(value: string | Date | null | undefined, short = false): string {
  if (!value) return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "—";
  return (short ? shortFormat : dateTimeFormat).format(date);
}
