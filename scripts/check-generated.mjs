#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runCommentCiteCheck } from './check-comment-cites.mjs';

execFileSync(process.execPath, ['scripts/generate-creation-skills.mjs', '--check'], { stdio: 'inherit' });

const paths = ['packages/dsl/schema', 'packages/dsl/skills/author/references/language.md', 'docs/dependencies.md'];
const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', ...paths], { encoding: 'utf8' }).trim();
assert.equal(status, '', `Generated release files are stale or untracked. Regenerate and commit them:\n${status}`);
execFileSync(process.execPath, ['scripts/generate-secret-shapes.mjs', '--check'], { stdio: 'inherit' });
execFileSync(process.execPath, ['scripts/generate-cloud-page.mjs', '--check'], { stdio: 'inherit' });
console.log('All generated schema, author language and dependency inventory files match the checkout.');
process.exitCode = runCommentCiteCheck();
