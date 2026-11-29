export const INTERVAL_MS = 4 * 60 * 60 * 1000;
export const SCHEDULE_MINUTE = 2;
export const DISPLAY_TIME_ZONE = "Asia/Tbilisi";

// The scheduler fires at minute 2 of every hour. An experiment only has work when one of
// its own candles has just closed, so its next run is minute 2 after its next close.
export function nextScheduledRun(now: Date, intervalMs: number = INTERVAL_MS): Date {
  const offset = SCHEDULE_MINUTE * 60 * 1000;
  const slot = Math.floor((now.getTime() - offset) / intervalMs) + 1;
  return new Date(slot * intervalMs + offset);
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
