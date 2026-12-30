import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const popplerPrograms = ['pdfinfo', 'pdftoppm', 'pdftotext'];
export const pdfPrograms = ['gs', ...popplerPrograms];

// The first of these programs that is not on PATH. For a test that has a stand-in, in CI too.
export function missingProgram(program) {
  const dirs = process.env.PATH?.split(delimiter) ?? [];
  const names = Array.isArray(program) ? program : [program];
  return names.find((name) => !dirs.some((dir) => existsSync(join(dir, name))));
}

// Pass the test context inside a test so a missing program fails only that test in CI.
// Without a context the return value is node:test's skip option.
export function skipIfMissing(program, t) {
  const missing = missingProgram(program);
  if (!missing) return false;
  const reason = `needs ${missing === 'gs' ? 'gs (Ghostscript)' : missing} on PATH`;
  if (process.env.CI !== undefined) throw new Error(reason);
  t?.skip(reason);
  return reason;
}
