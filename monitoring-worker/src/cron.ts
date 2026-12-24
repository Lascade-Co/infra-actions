// Cloudflare's Cron Trigger syntax, in UTC: https://developers.cloudflare.com/workers/configuration/cron-triggers/
// A wrong due time becomes a false phone call, so anything the documentation leaves open is "not understood".

export interface Cron {
  /** Ascending, as are hours. */
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly months: ReadonlySet<number>;
  /** Weekday is Cloudflare's: 1 is Sunday, 7 is Saturday. */
  readonly day: (date: number, weekday: number, length: number) => boolean;
}

type Day = Cron["day"];
const DAY = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** A number, or a name standing for its position plus one, within the field's bounds. */
function value(text: string, min: number, max: number, names: string[]): number | undefined {
  const named = names.indexOf(text.toLowerCase()) + 1;
  const n = named || (/^\d+$/.test(text) ? Number(text) : NaN);
  return n >= min && n <= max ? n : undefined;
}

/** `*`, values, ranges and lists. A step needs `*` or a range: dialects disagree about `5/15`. */
function field(text: string, min: number, max: number, names: string[] = []): number[] | undefined {
  const found = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(?:(\*)|([a-z\d]+)(?:-([a-z\d]+))?)(?:\/(\d+))?$/i.exec(part);
    if (!match) return;
    const [, star, first, last, step] = match;
    if (star && !step && text !== "*") return;
    if (!star && step && !last) return;
    const from = star ? min : value(first!, min, max, names);
    const to = star ? max : last ? value(last, min, max, names) : from;
    const by = Number(step ?? 1);
    // A range that wraps around isn't documented, and a step as wide as the field isn't clearly meant.
    if (from === undefined || to === undefined || from > to || by < 1 || by > max - min) return;
    for (let n = from; n <= to; n += by) found.add(n);
  }
  return [...found].sort((a, b) => a - b);
}

// L, W and # are only read as the whole field; inside lists and ranges their meaning isn't documented.
function dayOfMonth(text: string): Day | undefined {
  if (text === "L") return (date, _, length) => date === length;
  // The last weekday of the month: its last day, or the Friday before a weekend that ends it.
  if (text === "LW") return (date, weekday, length) =>
    weekday > 1 && weekday < 7 && (date === length || (weekday === 6 && date >= length - 2));
  const nearest = /^(\d+)W$/.exec(text);
  if (nearest) {
    // Past the 28th, nothing says what a month without that day does.
    const n = value(nearest[1]!, 1, 28, []);
    if (n === undefined) return;
    return (date, weekday, length) => {
      if (weekday === 1 || weekday === 7) return false;
      if (date === n) return true;
      // Monday takes over from Sunday the day before, and from a Saturday the 1st, which can't go back a month.
      if (weekday === 2 && (date === n + 1 || (n === 1 && date === 3))) return true;
      // Friday takes over from Saturday the day after, and from a Sunday that ends the month.
      return weekday === 6 && (date === n - 1 || (n === length && date === n - 2));
    };
  }
  const dates = field(text, 1, 31);
  return dates && ((date) => dates.includes(date));
}

function dayOfWeek(text: string): Day | undefined {
  const special = /^([A-Za-z\d]+?)(?:(L)|#([1-5]))$/.exec(text);
  if (special) {
    const [, name, last, nth] = special;
    const day = value(name!, 1, 7, WEEKDAYS);
    if (day === undefined) return;
    return last
      ? (date, weekday, length) => weekday === day && date + 7 > length
      : (date, weekday) => weekday === day && Math.ceil(date / 7) === Number(nth);
  }
  const days = field(text, 1, 7, WEEKDAYS);
  return days && ((_, weekday) => days.includes(weekday));
}

/** undefined: not understood. Never throws. */
export function parseCron(text: string): Cron | undefined {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) return;
  const [minute, hour, date, month, weekday] = parts as [string, string, string, string, string];
  // Cloudflare doesn't say whether two restricted day fields mean "and" or "or".
  if (date !== "*" && weekday !== "*") return;
  const minutes = field(minute, 0, 59), hours = field(hour, 0, 23), months = field(month, 1, 12, MONTHS);
  const day = weekday === "*" ? dayOfMonth(date) : dayOfWeek(weekday);
  return minutes && hours && months && day ? { minutes, hours, months: new Set(months), day } : undefined;
}

/** Due minutes (epoch ms) in (after, through], ascending. At most `limit` (default 2000). */
export function dueTimes(cron: Cron, after: number, through: number, limit = 2000): number[] {
  const due: number[] = [];
  // An endless window would never be walked to its end by a schedule that never fires.
  if (!Number.isFinite(after) || !Number.isFinite(through)) return due;
  // By day, not by minute, so a yearly schedule stays cheap.
  for (let start = Math.floor(after / DAY) * DAY; start <= through && due.length < limit; start += DAY) {
    const at = new Date(start), month = at.getUTCMonth() + 1;
    if (!cron.months.has(month)) continue;
    const length = new Date(Date.UTC(at.getUTCFullYear(), month, 0)).getUTCDate();
    if (!cron.day(at.getUTCDate(), at.getUTCDay() + 1, length)) continue;
    for (const hour of cron.hours) for (const minute of cron.minutes) {
      const time = start + (hour * 60 + minute) * 60_000;
      if (time > after && time <= through && due.length < limit) due.push(time);
    }
  }
  return due;
}

/** The shortest gap among the next 50 due times is under 60 minutes. */
export function moreOftenThanHourly(cron: Cron, from: number): boolean {
  // The horizon ends the search for schedules that never fire, such as 31 February. Nine years reaches the next
  // 29 February even across 2100, and two runs under an hour apart show up on the same day.
  const times = dueTimes(cron, from, from + 9 * 366 * DAY, 50);
  return times.some((time, i) => i > 0 && time - times[i - 1]! < 60 * 60_000);
}
