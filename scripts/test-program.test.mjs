import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { missingProgram, skipIfMissing } from './test-program.mjs';

function isolatedPath(t) {
  const bin = mkdtempSync(join(tmpdir(), 'test-program-'));
  const { PATH, CI } = process.env;
  t.after(() => {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    if (CI === undefined) delete process.env.CI;
    else process.env.CI = CI;
    rmSync(bin, { recursive: true, force: true });
  });
  process.env.PATH = [join(bin, 'absent'), bin].join(delimiter);
  delete process.env.CI;
  return bin;
}

test('a program anywhere on PATH runs locally and in CI', (t) => {
  const bin = isolatedPath(t);
  writeFileSync(join(bin, 'gs'), '', { mode: 0o755 });
  assert.equal(skipIfMissing('gs'), false);
  process.env.CI = '1';
  assert.equal(skipIfMissing('gs'), false);
});

test('a missing program gives node:test a reason to skip locally', (t) => {
  isolatedPath(t);
  assert.equal(skipIfMissing('gs'), 'needs gs (Ghostscript) on PATH');
  assert.equal(skipIfMissing('jq'), 'needs jq on PATH');
});

test('a missing program fails the test whenever CI is set', (t) => {
  isolatedPath(t);
  process.env.CI = '1';
  assert.throws(() => skipIfMissing('gs'), { message: 'needs gs (Ghostscript) on PATH' });
  process.env.CI = '';
  assert.throws(() => skipIfMissing('jq'), { message: 'needs jq on PATH' });
});

test('only the first missing program reaches the test as a skip reason', (t) => {
  const bin = isolatedPath(t);
  writeFileSync(join(bin, 'gs'), '', { mode: 0o755 });
  const reasons = [];
  const context = { skip: (reason) => reasons.push(reason) };
  assert.equal(skipIfMissing(['gs', 'pdfinfo', 'pdftoppm'], context), 'needs pdfinfo on PATH');
  process.env.CI = '1';
  assert.throws(() => skipIfMissing('jq', context), { message: 'needs jq on PATH' });
  assert.deepEqual(reasons, ['needs pdfinfo on PATH']);
});

test('a test with a stand-in is told of a missing program in CI too, without failing', (t) => {
  const bin = isolatedPath(t);
  writeFileSync(join(bin, 'pdfinfo'), '', { mode: 0o755 });
  process.env.CI = '1';
  assert.equal(missingProgram(['pdfinfo', 'pdftoppm']), 'pdftoppm');
  assert.equal(missingProgram('pdfinfo'), undefined);
});
