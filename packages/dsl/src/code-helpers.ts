// What a code node can name besides its state and ctx: pure helpers with no clock, no I/O and no randomness, so a
// run stays a function of its input. `Date` stays unavailable (it reads the clock); `dates` does calendar arithmetic
// on ISO dates instead.
//
// The helpers are written once, as source: the engine evaluates it here, and a host that runs code nodes itself
// (`WorkflowDeps.runCode`, in another process or sandbox) prepends the same source so `dates` means the same there.

/** JavaScript that declares `const dates`, frozen. A host executor runs it before a code node's expression. */
export const CODE_HELPERS_SOURCE = `const dates = (() => {
  "use strict";
  const DATE = /^(\\d{4})-(\\d{2})-(\\d{2})$/;
  const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const monthDays = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  const parse = (value) => {
    const match = typeof value === "string" ? DATE.exec(value) : null;
    if (!match) return null;
    const y = Number(match[1]), m = Number(match[2]), d = Number(match[3]);
    return m >= 1 && m <= 12 && d >= 1 && d <= monthDays(y, m) ? [y, m, d] : null;
  };
  const show = (value) => (value === undefined ? "undefined" : JSON.stringify(value));
  // Days since 1970-01-01 in the proleptic Gregorian calendar (H. Hinnant's days_from_civil), integers only.
  const dayNumber = (fn, value) => {
    const parts = parse(value);
    if (!parts) throw new TypeError("dates." + fn + ": " + show(value) + " is not a YYYY-MM-DD calendar date");
    const [y, m, d] = parts;
    const yy = m <= 2 ? y - 1 : y;
    const era = Math.floor(yy / 400);
    const yoe = yy - era * 400;
    const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
    return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
  };
  const fromDayNumber = (fn, n) => {
    const z = n + 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const m = mp < 10 ? mp + 3 : mp - 9;
    const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
    if (y < 0 || y > 9999) throw new RangeError("dates." + fn + ": the result is outside the years 0000 to 9999");
    return String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  };
  return Object.freeze({
    /** Whether the value is a real calendar date written YYYY-MM-DD. */
    isDate: (value) => parse(value) !== null,
    /** Whole days from a to b: positive when b is later. */
    daysBetween: (a, b) => dayNumber("daysBetween", b) - dayNumber("daysBetween", a),
    /** The date n whole days after (or, negative, before) the given one. */
    addDays: (date, n) => {
      const start = dayNumber("addDays", date);
      if (!Number.isInteger(n)) throw new TypeError("dates.addDays: " + show(n) + " is not a whole number of days");
      return fromDayNumber("addDays", start + n);
    },
    /** -1, 0 or 1 as a is before, the same as or after b. */
    compare: (a, b) => Math.sign(dayNumber("compare", a) - dayNumber("compare", b)),
    /** The ISO weekday: 1 for Monday to 7 for Sunday. */
    weekday: (date) => ((((dayNumber("weekday", date) % 7) + 7) % 7 + 3) % 7) + 1,
  });
})();`;

/** The names CODE_HELPERS_SOURCE binds, in the order the engine passes them to a code node. */
export const CODE_HELPER_NAMES = ["dates"] as const;

export type CodeDates = {
  isDate(value: unknown): boolean;
  daysBetween(a: string, b: string): number;
  addDays(date: string, n: number): string;
  compare(a: string, b: string): -1 | 0 | 1;
  weekday(date: string): 1 | 2 | 3 | 4 | 5 | 6 | 7;
};

/** The helpers as the engine passes them to its own code nodes. */
export const codeHelpers: Readonly<{ dates: CodeDates }> = Object.freeze(
  new Function(`"use strict";\n${CODE_HELPERS_SOURCE}\nreturn { dates };`)() as { dates: CodeDates },
);
