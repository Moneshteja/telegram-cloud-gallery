// Daily backup schedule helpers. All times use the device's local clock and local date.

export function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseScheduleTime(time: string): { h: number; m: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || "").trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return { h, m };
}

export function scheduledForDay(now: Date, time: string): Date | null {
  const t = parseScheduleTime(time);
  if (!t) return null;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), t.h, t.m, 0, 0);
}

// True when the daily backup for today is due and was not run or tried yet today.
// The date check uses the local calendar day, not the UTC day.
export function isBackupDue(
  now: Date,
  time: string,
  lastRun: string | null,
  lastAttempt: string | null,
): boolean {
  const sched = scheduledForDay(now, time);
  if (!sched) return false;
  const today = localDayKey(now);
  if (lastRun === today) return false;
  if (lastAttempt === today) return false;
  if (now.getTime() < sched.getTime()) return false;
  return true;
}
