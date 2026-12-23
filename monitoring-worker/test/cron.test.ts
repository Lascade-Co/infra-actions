import { expect, it } from "vitest";
import { dueTimes, moreOftenThanHourly, parseCron } from "../src/cron.js";

const at = "2027-01-01T00:00Z"; // a Friday
const minutes = (times: number[]) => times.map((t) => new Date(t).toISOString().slice(0, 16) + "Z");
function next(text: string, from: string, n: number): string[] {
  const cron = parseCron(text);
  if (!cron) throw new Error(`not understood: ${text}`);
  const after = Date.parse(from);
  return minutes(dueTimes(cron, after, after + 10 * 366 * 86_400_000, n));
}
const often = (text: string) => moreOftenThanHourly(parseCron(text)!, Date.parse(at));

it("gives the due times Cloudflare documents", () => {
  expect(next("*/45 * * * *", at, 3)).toEqual(["2027-01-01T00:45Z", "2027-01-01T01:00Z", "2027-01-01T01:45Z"]);
  expect(next("0 15 1 * *", at, 2)).toEqual(["2027-01-01T15:00Z", "2027-02-01T15:00Z"]);
  expect(next("59 23 LW * *", at, 2)).toEqual(["2027-01-29T23:59Z", "2027-02-26T23:59Z"]);
  expect(next("0 9 L * *", at, 2)).toEqual(["2027-01-31T09:00Z", "2027-02-28T09:00Z"]);
  expect(next("0 9 15W * *", "2027-05-01T00:00Z", 1)).toEqual(["2027-05-14T09:00Z"]);
  expect(next("0 9 1W * *", "2027-05-01T00:00Z", 1)).toEqual(["2027-05-03T09:00Z"]);
  expect(next("0 9 * * 1", at, 1)).toEqual(["2027-01-03T09:00Z"]); // 1 is Sunday
  expect(next("0 9 * * MON", at, 1)).toEqual(["2027-01-04T09:00Z"]);
  expect(next("0 9 * * fri#2", at, 1)).toEqual(["2027-01-08T09:00Z"]);
  expect(next("0 9 * * 6L", at, 1)).toEqual(["2027-01-29T09:00Z"]);
  expect(next("0 9 * jan,JUL *", at, 1)).toEqual(["2027-01-01T09:00Z"]);
});

it("handles short months, leap years and the month's edges", () => {
  expect(next("0 9 31 * *", at, 2)).toEqual(["2027-01-31T09:00Z", "2027-03-31T09:00Z"]);
  expect(next("0 9 L 2 *", "2028-01-01T00:00Z", 1)).toEqual(["2028-02-29T09:00Z"]);
  expect(next("0 9 29 2 *", at, 2)).toEqual(["2028-02-29T09:00Z", "2032-02-29T09:00Z"]);
  expect(next("0 9 * * fri#5", at, 2)).toEqual(["2027-01-29T09:00Z", "2027-04-30T09:00Z"]);
  expect(next("0 9 28W 2 *", at, 1)).toEqual(["2027-02-26T09:00Z"]); // Sunday the last day: back to Friday
  expect(next("0 9 15W 8 *", at, 1)).toEqual(["2027-08-16T09:00Z"]); // Sunday: on to Monday
  expect(next("0 9 LW 7 *", at, 1)).toEqual(["2027-07-30T09:00Z"]); // Saturday the 31st
});

it("keeps nW and LW on a day that is already a weekday", () => {
  expect(next("0 9 15W 6 *", at, 2)).toEqual(["2027-06-15T09:00Z", "2028-06-15T09:00Z"]);
  expect(next("0 9 LW 3 *", at, 2)).toEqual(["2027-03-31T09:00Z", "2028-03-31T09:00Z"]);
  expect(next("0 9 1W 8 *", at, 1)).toEqual(["2027-08-02T09:00Z"]); // the 1st is a Sunday
});

it("finds 29 February across 2100, which isn't a leap year", () => {
  const cron = parseCron("0 0 29 2 *")!;
  expect(minutes(dueTimes(cron, Date.parse("2096-01-01T00:00Z"), Date.parse("2104-12-31T00:00Z")))).toEqual(["2096-02-29T00:00Z", "2104-02-29T00:00Z"]);
  // The longest wait there is for two of them: both must be inside the horizon.
  expect(moreOftenThanHourly(parseCron("0,1 0 29 2 *")!, Date.parse("2096-03-01T00:00Z"))).toBe(true);
  expect(dueTimes(parseCron("0 0 31 2 *")!, Date.parse(at), Date.parse("2104-12-31T00:00Z"))).toEqual([]);
});

it("gives nothing for a window that isn't made of finite times", () => {
  const cron = parseCron("* * * * *")!, t = Date.parse(at);
  for (const bad of [NaN, Infinity, -Infinity]) {
    expect(dueTimes(cron, bad, t)).toEqual([]);
    expect(dueTimes(cron, t, bad)).toEqual([]);
  }
  // Never due, so only the window itself can end the search.
  expect(dueTimes(parseCron("0 0 31 2 *")!, t, Infinity)).toEqual([]);
});

it("reads weekday names in any case before L and #", () => {
  expect(next("0 9 * * FRI#2", at, 1)).toEqual(["2027-01-08T09:00Z"]);
  expect(next("0 9 * * FriL", at, 1)).toEqual(["2027-01-29T09:00Z"]);
});

it("starts steps at the field's or range's minimum and reads names and lists", () => {
  expect(next("0 0 */10 1 *", "2026-12-31T23:59Z", 4)).toEqual(["2027-01-01T00:00Z", "2027-01-11T00:00Z", "2027-01-21T00:00Z", "2027-01-31T00:00Z"]);
  expect(next("10-40/15 3,1 * * *", at, 4)).toEqual(["2027-01-01T01:10Z", "2027-01-01T01:25Z", "2027-01-01T01:40Z", "2027-01-01T03:10Z"]);
  expect(next("  0  9 * FEB-mar sat-SAT ", at, 1)).toEqual(["2027-02-06T09:00Z"]);
  expect(next("0 9 * * */3", at, 3)).toEqual(["2027-01-02T09:00Z", "2027-01-03T09:00Z", "2027-01-06T09:00Z"]);
});

it("returns due times after `after`, up to and including `through`", () => {
  const cron = parseCron("*/15 * * * *")!;
  const after = Date.parse("2027-01-01T00:15Z");
  expect(minutes(dueTimes(cron, after, Date.parse("2027-01-01T00:45Z")))).toEqual(["2027-01-01T00:30Z", "2027-01-01T00:45Z"]);
  expect(minutes(dueTimes(cron, after - 1, after))).toEqual(["2027-01-01T00:15Z"]);
  expect(dueTimes(cron, after, after)).toEqual([]);
  expect(dueTimes(cron, after, after + 365 * 86_400_000)).toHaveLength(2000);
  expect(dueTimes(cron, after, after + 86_400_000, 0)).toEqual([]);
});

it.each([
  "", "* * * *", "* * * * * *", "60 * * * *", "0 24 * * *", "0 9 0 * *", "0 9 32 * *", "0 9 * 13 *", "0 9 * 0 *",
  "0 9 * * 0", "0 9 * * 8", "a * * * *", "*/0 * * * *", "5-1 * * * *", "0 9 * nov-feb *", "0 9 * * fri-mon",
  "1, * * * *", "1-2-3 * * * *", "1/2/3 * * * *", "-1 * * * *", "1.5 * * * *", "*,5 * * * *", "JAN * * * *",
  "0 9 MON * *", "0 9 * MON *", "0 9 * * JAN", "@daily",
  // Both day fields restricted: Cloudflare doesn't say whether that means "and" or "or".
  "0 9 1 * 2", "0 9 */2 * MON", "0 9 L * 6L", "0 9 1-31 * MON", "0 9 */1 * 2",
  // Step from a single value: cron dialects disagree.
  "5/15 * * * *", "0 9 * * MON/2",
  // A step wider than the field (or the whole-field range) isn't clearly meant.
  "*/90 * * * *", "*/60 * * * *", "0 */24 * * *", "0 9 */32 * *", "0 9 * */13 *", "0 9 * * */8",
  // Quartz extras, and special forms anywhere but alone in their field.
  "0 9 ? * *", "0 9 * * ?", "0 9 * * L", "0 9 L-3 * *", "0 9 1,L * *", "0 9 1W,15W * *", "0 9 1-5W * *", "0 9 * * 1,6L",
  "0 9 * * MON#1,FRI#1", "0 9 * * 2#0", "0 9 * * 2#6", "0 9 * * #2", "0 9 W * *", "0 9 0W * *", "0 9 32W * *", "0 9 WL * *",
  "0 9 l * *", "0 9 lw * *", "0 9 15w * *", "0 9 * * 6l", "0 9 * L *", "L * * * *",
  // Nothing says what a month without the 29th to 31st does with these.
  "0 9 29W * *", "0 9 31W * *",
])("does not understand %j", (bad) => {
  expect(parseCron(bad)).toBeUndefined();
});

it("tells whether a schedule runs more often than hourly", () => {
  for (const text of ["*/5 * * * *", "0,30 9 * * 1", "*/45 * * * *", "0,59 0,23 * * *", "0,1 0 29 2 *"]) expect(often(text), text).toBe(true);
  for (const text of ["0 * * * *", "17 3 * * *", "0 9 1 * *", "0 9 29 2 *"]) expect(often(text), text).toBe(false);
  expect(often("*/5 * 31 2 *")).toBe(false); // never due at all
});
