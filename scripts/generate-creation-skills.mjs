#!/usr/bin/env node
// Hash the canonical creation workflow as one revision. --check refuses stale metadata without changing a file.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { isMain } from './is-main.mjs';

const canonical = fileURLToPath(new URL('../packages/serve/skills/agentrun-create/', import.meta.url));
const paths = [
  'SKILL.md', 'references/build-host.md', 'references/coding-agent.md', 'references/local-server.md',
  ...['generative-ai', 'gtm', 'coding', 'research', 'personal-automation'].map(name => `use-cases/agentrun-create-${name}/SKILL.md`),
].sort();
const sha = value => createHash('sha256').update(value).digest('hex');

function manifestFor(directory) {
  const files = Object.fromEntries(paths.map(path => {
    let current = directory;
    for (const part of path.split('/')) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Skill source ${path} is a symbolic link.`);
    }
    if (!lstatSync(current).isFile()) throw new Error(`Skill source ${path} is not a regular file.`);
    return [path, sha(readFileSync(current))];
  }));
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(join(directory, 'SKILL.md'), 'utf8'));
  const skill = frontmatter && parse(frontmatter[1]);
  if (skill?.name !== 'agentrun-create' || typeof skill.metadata?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(skill.metadata.version)) throw new Error('The common skill must name agentrun-create and a metadata.version in major.minor.patch form.');
  return JSON.stringify({ name: skill.name, version: skill.metadata.version, sha256: sha(JSON.stringify(files)), files }, null, 2) + '\n';
}

if (isMain(import.meta)) {
  try {
    const { values } = parseArgs({ options: { check: { type: 'boolean' }, directory: { type: 'string' } }, allowPositionals: false });
    const directory = values.directory ?? canonical;
    const path = join(directory, 'manifest.json');
    const output = manifestFor(directory);
    if (values.check) {
      if (readFileSync(path, 'utf8') !== output) throw new Error('Creation skill manifest is stale; run node scripts/generate-creation-skills.mjs.');
      console.log('Creation skill manifest matches the canonical files.');
    } else {
      writeFileSync(path, output);
      console.log('Generated creation skill manifest.');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
