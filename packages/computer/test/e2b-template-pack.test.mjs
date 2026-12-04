// E2B's template upload packs a build context with tar (e2b's spoolTarArchive): `create` is the one thing it imports from
// tar. This repository resolves e2b's tar to 8 (pnpm-workspace.yaml's overrides), a major past the ^7.5.22 e2b asks for, so
// this runs e2b's own call on the tar e2b resolves here, over the context build-e2b.mjs uploads (box/), and reads the archive
// back with tar and with the system's tar.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const box = join(here, '..', 'box');
const e2bManifest = createRequire(join(root, 'package.json')).resolve('e2b/package.json');
const fromE2b = createRequire(e2bManifest);

test("e2b imports only tar's create, and the tar it resolves here is 8 or later", () => {
	const dist = readFileSync(join(dirname(e2bManifest), 'dist', 'index.js'), 'utf8');
	assert.deepEqual(dist.match(/dynamicImport\("tar"\)/g), ['dynamicImport("tar")'], 'one tar import in e2b');
	assert.match(dist, /const \{ create \} = await dynamicImport\("tar"\);/);
	assert.ok(Number(fromE2b('tar/package.json').version.split('.')[0]) >= 8, `e2b's tar is ${fromE2b('tar/package.json').version}`);
});

test("e2b's pack call on its tar writes the box context, and tar and the system's tar read it back", async () => {
	const tar = await import(fromE2b.resolve('tar'));
	const names = readdirSync(box).filter((name) => statSync(join(box, name)).isFile()).sort();
	const out = mkdtempSync(join(tmpdir(), 'e2b-pack-'));
	try {
		const file = join(out, 'context.tar.gz');
		// e2b 2.63.0's spoolTarArchive: create({ gzip, cwd: fileContextPath, follow: resolveSymlinks, noDirRecurse: true, file }, filePaths).
		await tar.create({ gzip: true, cwd: box, follow: false, noDirRecurse: true, file }, names);
		const listed = [];
		await tar.list({ file, onReadEntry: (entry) => listed.push([entry.path, entry.size]) });
		assert.deepEqual(listed, names.map((name) => [name, statSync(join(box, name)).size]));
		assert.deepEqual(execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).trim().split('\n'), names);
		for (const name of names) assert.ok(execFileSync('tar', ['-xzOf', file, name]).equals(readFileSync(join(box, name))), `${name} reads back byte for byte`);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});
