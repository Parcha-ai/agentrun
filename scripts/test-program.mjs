import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const popplerPrograms = ['pdfinfo', 'pdftoppm', 'pdftotext'];
export const pdfPrograms = ['gs', ...popplerPrograms];

// Pass the test context inside a test so a missing program fails only that test in CI.
// Without a context the return value is node:test's skip option.
export function skipIfMissing(program, t) {
  const dirs = process.env.PATH?.split(delimiter) ?? [];
  const names = Array.isArray(program) ? program : [program];
  const missing = names.find((name) => !dirs.some((dir) => existsSync(join(dir, name))));
  if (!missing) return false;
  const reason = `needs ${missing === 'gs' ? 'gs (Ghostscript)' : missing} on PATH`;
  if (process.env.CI !== undefined) throw new Error(reason);
  t?.skip(reason);
  return reason;
}
