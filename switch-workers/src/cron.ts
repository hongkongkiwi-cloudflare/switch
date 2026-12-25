// A five-field cron matcher (minute, hour, day-of-month, month, day-of-week)
// with `*`, lists, ranges and `*/n` steps — enough for what room schedules
// use. Rules evaluate against the schedule's timezone (IANA name) via
// Intl: wall-clock fields are matched on the local timeline and resolved
// back to UTC instants, so a `9:00` rule fires at 9:00 local, DST shifts
// included (offset resolved twice around the boundary).

export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number> | null; // null = *
  months: Set<number>;
  daysOfWeek: Set<number> | null; // null = *
}

function parseField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step: ${part}`);
    let lo = min;
    let hi = max;
    if (rangePart !== "*") {
      const [a, b] = rangePart.includes("-") ? rangePart.split("-") : [rangePart, rangePart];
      lo = Number(a);
      hi = b === undefined ? Number(a) : Number(b);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new Error(`bad cron range: ${part}`);
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (out.size === 0) throw new Error("empty cron field");
  return out;
}

export function parseCron(rule: string): CronFields {
  const parts = rule.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields, got ${parts.length}`);
  return {
    minutes: parseField(parts[0], 0, 59),
    hours: parseField(parts[1], 0, 23),
    daysOfMonth: parts[2] === "*" ? null : parseField(parts[2], 1, 31),
    months: parseField(parts[3], 1, 12),
    daysOfWeek: parts[4] === "*" ? null : parseField(parts[4], 0, 6),
  };
}

/** Both day fields are restricted: cron fires when either matches (vixie). */
export function cronMatches(fields: CronFields, d: Date): boolean {
  if (!fields.minutes.has(d.getUTCMinutes())) return false;
  if (!fields.hours.has(d.getUTCHours())) return false;
  if (!fields.months.has(d.getUTCMonth() + 1)) return false;
  const domOk = fields.daysOfMonth === null || fields.daysOfMonth.has(d.getUTCDate());
  const dowOk = fields.daysOfWeek === null || fields.daysOfWeek.has(d.getUTCDay());
  if (fields.daysOfMonth !== null && fields.daysOfWeek !== null) return domOk || dowOk;
  return domOk && dowOk;
}

/** The local wall-clock fields of `instant` in `timeZone`, as a pseudo-UTC
 * date whose UTC getters read the wall clock (so cronMatches works on it). */
function wallClock(instant: Date, timeZone: string): Date | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23",
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(instant).map((p) => [p.type, p.value]),
    ) as Record<string, string>;
    const pseudo = new Date(0);
    pseudo.setUTCFullYear(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    );
    pseudo.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
    return pseudo;
  } catch {
    return null; // unknown IANA timezone
  }
}

/** The UTC instant whose wall clock in `timeZone` is the pseudo date `wall`. */
function wallToInstant(wall: Date, timeZone: string): Date {
  const guess = new Date(wall.getTime());
  for (let i = 0; i < 2; i++) {
    const asWall = wallClock(guess, timeZone);
    if (!asWall) return guess;
    const drift = wall.getTime() - asWall.getTime();
    if (drift === 0) return guess;
    guess.setTime(guess.getTime() + drift);
  }
  return guess;
}

/** The next minute at or after `from` (exclusive) the rule fires in
 * `timeZone` (IANA name; UTC when absent or unknown), ISO 8601; null after
 * ~2 years of looking. */
export function nextCronRun(rule: string, from: Date, timeZone?: string | null): string | null {
  const fields = parseCron(rule);
  if (!timeZone || timeZone === "UTC" || timeZone === "Etc/UTC") {
    const d = new Date(from.getTime());
    d.setUTCSeconds(0, 0);
    d.setUTCMinutes(d.getUTCMinutes() + 1);
    for (let i = 0; i < 366 * 24 * 60; i++) {
      if (cronMatches(fields, d)) return d.toISOString();
      d.setUTCMinutes(d.getUTCMinutes() + 1);
    }
    return null;
  }
  // Match on the wall clock, stepping local minutes on a pseudo-UTC
  // timeline, then resolve each hit to a real UTC instant.
  let wall = wallClock(from, timeZone);
  if (!wall) return nextCronRun(rule, from); // unknown timezone: evaluate in UTC
  wall.setUTCSeconds(0, 0);
  wall.setUTCMinutes(wall.getUTCMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(fields, wall)) {
      return wallToInstant(new Date(wall.getTime()), timeZone).toISOString();
    }
    wall.setUTCMinutes(wall.getUTCMinutes() + 1);
  }
  return null;
}
