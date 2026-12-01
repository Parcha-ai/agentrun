import test from 'node:test';
import assert from 'node:assert/strict';
import { CODE_HELPERS_SOURCE, compileTransform, dryRunWorkflow, runWorkflow, validateWorkflow } from '../dist/index.js';

// Code nodes have no `Date` (no clock: a run stays a function of its input). They have `dates`, pure calendar
// arithmetic on ISO dates ("YYYY-MM-DD"): isDate, daysBetween, addDays, compare, weekday.

const evaluate = (expression, state = {}) => compileTransform(`s => (${expression})`)(state);

test('calendar facts', () => {
  assert.equal(evaluate("dates.daysBetween('2026-02-27', '2026-03-01')"), 2);
  assert.equal(evaluate("dates.daysBetween('2024-02-28', '2024-03-01')"), 2, '2024 is a leap year');
  assert.equal(evaluate("dates.daysBetween('2100-02-28', '2100-03-01')"), 1, '2100 is not');
  assert.equal(evaluate("dates.daysBetween('2000-02-28', '2000-03-01')"), 2, '2000 is');
  assert.equal(evaluate("dates.daysBetween('2026-03-01', '2026-02-27')"), -2);
  assert.equal(evaluate("dates.daysBetween('1970-01-01', '2026-12-01')"), 20788);
  assert.equal(evaluate("dates.addDays('2026-12-30', 3)"), '2027-01-02');
  assert.equal(evaluate("dates.addDays('2024-03-01', -1)"), '2024-02-29');
  assert.equal(evaluate("dates.addDays('2026-12-01', 0)"), '2026-12-01');
  assert.equal(evaluate("dates.compare('2026-12-01', '2027-01-01')"), -1);
  assert.equal(evaluate("dates.compare('2027-01-01', '2026-12-01')"), 1);
  assert.equal(evaluate("dates.compare('2026-12-01', '2026-12-01')"), 0);
  assert.equal(evaluate("dates.weekday('1970-01-01')"), 4, 'a Thursday; ISO weekdays run 1 (Monday) to 7 (Sunday)');
  assert.equal(evaluate("dates.weekday('2026-12-01')"), 2, 'a Tuesday');
  assert.equal(evaluate("dates.weekday('2026-12-06')"), 7, 'a Sunday');
  assert.equal(evaluate("dates.isDate('2024-02-29')"), true);
  for (const value of ["'2026-02-29'", "'2026-13-01'", "'2026-1-01'", "'2026-12-01T10:00:00Z'", "20261201", 'null']) {
    assert.equal(evaluate(`dates.isDate(${value})`), false, value);
  }
});

test('every day from 1900 to 2100 agrees with the proleptic Gregorian calendar', () => {
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const day = 86_400_000;
  const start = Date.UTC(1900, 0, 1);
  const helpers = compileTransform('s => dates')({});
  for (let ms = start, n = 0; ms <= Date.UTC(2100, 11, 31); ms += day, n++) {
    const date = iso(ms);
    assert.equal(helpers.daysBetween('1900-01-01', date), n, date);
    assert.equal(helpers.addDays('1900-01-01', n), date);
    assert.equal(helpers.weekday(date), ((new Date(ms).getUTCDay() + 6) % 7) + 1, date);
  }
});

test('a value that is not a calendar date is an error naming it, never a guess', () => {
  assert.throws(() => evaluate("dates.daysBetween('2026-02-30', '2026-03-01')"), /dates\.daysBetween: "2026-02-30" is not a YYYY-MM-DD calendar date/);
  assert.throws(() => evaluate("dates.addDays('2026-12-01T10:00:00Z', 1)"), /dates\.addDays: "2026-12-01T10:00:00Z" is not a YYYY-MM-DD calendar date/);
  assert.throws(() => evaluate("dates.addDays('2026-12-01', 1.5)"), /dates\.addDays: 1\.5 is not a whole number of days/);
  assert.throws(() => evaluate("dates.addDays('9999-12-31', 1)"), /dates\.addDays: the result is outside the years 0000 to 9999/);
  assert.throws(() => evaluate('dates.compare(undefined, "2026-12-01")'), /dates\.compare: undefined is not a YYYY-MM-DD calendar date/);
});

test('there is still no clock, and the helpers cannot be changed by one code node for the next', () => {
  assert.equal(evaluate('typeof Date'), 'undefined');
  assert.throws(() => compileTransform("s => { dates.addDays = () => 'x'; return 1 }")({}), TypeError);
  assert.equal(evaluate("dates.addDays('2026-12-01', 1)"), '2026-12-02');
});

test('CODE_HELPERS_SOURCE gives a host that runs code itself the same binding', () => {
  const hosted = new Function(`"use strict";\n${CODE_HELPERS_SOURCE}\nreturn dates;`)();
  const engine = compileTransform('s => dates')({});
  assert.deepEqual(Object.keys(hosted).sort(), Object.keys(engine).sort());
  for (const [a, b] of [['2024-02-28', '2024-03-01'], ['2026-12-31', '2026-01-01']]) {
    assert.equal(hosted.daysBetween(a, b), engine.daysBetween(a, b));
    assert.equal(hosted.addDays(a, 400), engine.addDays(a, 400));
    assert.equal(hosted.weekday(b), engine.weekday(b));
  }
});

const schemas = {
  In: { type: 'object', additionalProperties: false, required: ['ordered', 'today'], properties: { ordered: { type: 'string', format: 'date' }, today: { type: 'string', format: 'date' } } },
  Out: { type: 'object', additionalProperties: false, required: ['days', 'within_window', 'deadline'], properties: { days: { type: 'integer' }, within_window: { type: 'boolean' }, deadline: { type: 'string' } } },
};
const RETURN_WINDOW = {
  v: 2, name: 'return-window', schemas, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'result' },
  root: { node: 'code', label: 'window', code: "s => ({ result: { days: dates.daysBetween(s.ordered, s.today), within_window: dates.daysBetween(s.ordered, s.today) <= 30, deadline: dates.addDays(s.ordered, 30) } })" },
};

test('a dry run synthesizes only a plain string date; any other format still stands it down', async () => {
  const withInput = (ordered) => ({ ...RETURN_WINDOW, schemas: { ...schemas, In: { ...schemas.In, properties: { ...schemas.In.properties, ordered } } } });
  for (const ordered of [{ type: 'string', format: 'date-time' }, { type: 'string', format: 'date', pattern: '^2' }, { type: 'string', format: 'date', minLength: 11 }]) {
    const dry = await dryRunWorkflow(withInput(ordered));
    assert.equal(dry.status, 'not_run', JSON.stringify({ ordered, dry }));
  }
});

test('a date beside an anyOf or a oneOf stands a dry run down; a date inside the branch synthesis takes is synthesized', async () => {
  // A node's output, which the dry run synthesizes and then checks against its schema.
  const extracted = (ordered) => ({
    v: 2, name: 'extracted-date', input: { schemaId: 'Q' }, output: { schemaId: 'Out', path: 'result' },
    schemas: { Q: { type: 'object', properties: { q: { type: 'string' } } }, Got: { type: 'object', required: ['ordered'], properties: { ordered } }, Out: { type: 'object', properties: { deadline: { type: 'string' } } } },
    root: { node: 'chain', steps: [{ node: 'extract', label: 'got', instructions: 'Read it.', out: 'Got' }, { node: 'code', label: 'window', code: "s => ({ result: { deadline: dates.addDays(s.got.ordered, 30) } })" }] },
  });
  // Synthesis takes the branch, which does not carry the date.
  for (const ordered of [{ type: 'string', format: 'date', anyOf: [{ type: 'string' }, { type: 'null' }] }, { type: 'string', format: 'date', oneOf: [{ type: 'string', minLength: 1 }] }]) {
    const dry = await dryRunWorkflow(extracted(ordered), { input: { q: 'a' } });
    assert.equal(dry.status, 'not_run', JSON.stringify({ ordered, dry }));
  }
  for (const ordered of [{ anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] }, { oneOf: [{ type: 'string', format: 'date' }] }]) {
    assert.deepEqual(await dryRunWorkflow(extracted(ordered), { input: { q: 'a' } }), { ok: true, status: 'passed' }, JSON.stringify(ordered));
  }
});

test('a workflow uses them: it validates, dry-runs on synthesized dates and runs', async () => {
  assert.deepEqual(validateWorkflow(RETURN_WINDOW, { input: { ordered: '2026-11-15', today: '2026-12-01' } }), { ok: true });
  let synthesized;
  const dry = await dryRunWorkflow(RETURN_WINDOW, { onOutput: (value) => { synthesized = value; } });
  assert.deepEqual(dry, { ok: true, status: 'passed' });
  assert.deepEqual(synthesized, { days: 0, within_window: true, deadline: '2001-03-05' });
  const done = await runWorkflow(RETURN_WINDOW, { ordered: '2026-10-30', today: '2026-12-01' }, {});
  assert.deepEqual(done.output, { days: 32, within_window: false, deadline: '2026-11-29' });
});
