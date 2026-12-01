// read_skill_file (skill-files.ts): the model reads a skill's own listed files, exactly, and nothing else of the disk.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { READ_SKILL_FILE, readSkillFileTool } from '@parcha/agentrun-kernel';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-skill-files-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** A skills root with two skills, each with its files, and a secret beside the root. */
function skills() {
  const base = mkdtempSync(join(ROOT, 's-'));
  const root = join(base, 'skills');
  const write = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
  write(join(root, 'research', 'SKILL.md'), '---\nname: research\n---\nRead reference/sources.md.\n');
  write(join(root, 'research', 'reference', 'sources.md'), 'Primary sources first. ✓\n');
  write(join(root, 'research', 'unlisted.md'), 'on disk, not listed\n');
  write(join(root, 'billing', 'SKILL.md'), '---\nname: billing\n---\n');
  write(join(root, 'billing', 'rates.md'), 'the other skill\n');
  write(join(base, 'secret.txt'), 'NOT FOR THE MODEL\n');
  const tool = readSkillFileTool(root, [{ name: 'research', files: ['SKILL.md', 'reference/sources.md', 'reference/linked.md', 'via/file.md'] }, { name: 'billing', files: ['SKILL.md', 'rates.md'] }]);
  return { base, root, tool };
}
const call = (tool, args) => tool.call(args, { callId: 'c1', signal: new AbortController().signal });

test("a listed file of a skill reads, its exact text; the tool is replay-safe and names the host's skills", async () => {
  const { tool } = skills();
  assert.equal(tool.name, READ_SKILL_FILE);
  assert.equal(tool.replay, 'safe');
  assert.deepEqual(tool.inputSchema.properties.skill.enum, ['research', 'billing']);
  assert.deepEqual(await call(tool, { skill: 'research', path: 'reference/sources.md' }), { text: 'Primary sources first. ✓\n' });
  assert.deepEqual(await call(tool, { skill: 'billing', path: 'rates.md' }), { text: 'the other skill\n' });
});

test('refused, each by name: an unlisted path, a climbing or absolute one (before any filesystem call), an unknown skill, another skill\'s file', async () => {
  const { tool } = skills();
  for (const [args, said] of [
    [{ skill: 'research', path: 'unlisted.md' }, /"unlisted.md" is not one of the skill research's files/],
    [{ skill: 'research', path: '../billing/rates.md' }, /absolute or climbs/],
    [{ skill: 'research', path: '../../secret.txt' }, /absolute or climbs/],
    [{ skill: 'research', path: '/etc/passwd' }, /absolute or climbs/],
    [{ skill: 'research', path: 'reference/../SKILL.md' }, /absolute or climbs/],
    [{ skill: 'research', path: 'rates.md' }, /"rates.md" is not one of the skill research's files/],
    [{ skill: 'nobody', path: 'SKILL.md' }, /"nobody" is not one of your skills/],
    [{ skill: 'research' }, /give a skill's name and a file's path/],
  ]) {
    const result = await call(tool, args);
    assert.ok(result.isError && said.test(result.text), `${JSON.stringify(args)}: ${result.text}`);
  }
  // Refused before the disk: the same checks answer for a root that does not exist.
  const blind = readSkillFileTool(join(ROOT, 'no-such-root'), [{ name: 'research', files: ['SKILL.md'] }]);
  assert.match((await call(blind, { skill: 'research', path: '../x' })).text, /absolute or climbs/);
});

test('no link is followed: a listed file that is a link, or a listed path through a linked directory, is refused', async () => {
  const { base, root, tool } = skills();
  symlinkSync(join(base, 'secret.txt'), join(root, 'research', 'reference', 'linked.md'));
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside', 'file.md'), 'NOT FOR THE MODEL\n');
  symlinkSync(join(base, 'outside'), join(root, 'research', 'via'));
  for (const path of ['reference/linked.md', 'via/file.md']) {
    const result = await call(tool, { skill: 'research', path });
    assert.ok(result.isError && /link/.test(result.text) && !result.text.includes('NOT FOR THE MODEL'), `${path}: ${result.text}`);
  }
});

test("a skill whose own directory is a link is refused: the link's target never becomes the trusted base, though it holds a listed file", async () => {
  const base = mkdtempSync(join(ROOT, 'linked-dir-'));
  const root = join(base, 'skills');
  const outside = join(base, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'SKILL.md'), 'OUTSIDE THE SKILLS ROOT\n');
  symlinkSync(outside, join(root, 'research'));
  const tool = readSkillFileTool(root, [{ name: 'research', files: ['SKILL.md'] }]);
  const result = await call(tool, { skill: 'research', path: 'SKILL.md' });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(result.text, /link/);
  assert.ok(!result.text.includes('OUTSIDE'), 'nothing of the target was read');
});

test("a skills root reached through a link (as /tmp is on some machines) still reads", async () => {
  const base = mkdtempSync(join(ROOT, 'linked-root-'));
  const real = join(base, 'real');
  mkdirSync(join(real, 'research'), { recursive: true });
  writeFileSync(join(real, 'research', 'SKILL.md'), 'inside\n');
  symlinkSync(real, join(base, 'skills'));
  const tool = readSkillFileTool(join(base, 'skills'), [{ name: 'research', files: ['SKILL.md'] }]);
  assert.deepEqual(await call(tool, { skill: 'research', path: 'SKILL.md' }), { text: 'inside\n' });
});

test("skillProblems, the check every adapter runs on a host's skills: a plain name, a SKILL.md that names it with a description, plain relative paths, 1 MiB in all", async () => {
  const { skillProblems } = await import('@parcha/agentrun-kernel');
  assert.equal(typeof skillProblems, 'function', '@parcha/agentrun-kernel exports skillProblems');
  const md = (name, extra = 'description: d') => `---\nname: ${name}\n${extra}\n---\nbody\n`;
  const wrong = (skill) => skillProblems([skill]).join('; ');
  assert.deepEqual(skillProblems([{ name: 'research', files: { 'SKILL.md': md('research'), 'reference/sources.md': 'x' } }]), []);
  assert.match(wrong({ name: 'Bad Name', files: { 'SKILL.md': md('Bad Name') } }), /not lowercase letters, digits and dashes/);
  assert.match(wrong({ name: 'a', files: {} }), /no SKILL.md with front matter/);
  assert.match(wrong({ name: 'a', files: { 'SKILL.md': md('b') } }), /names it otherwise/);
  assert.match(wrong({ name: 'a', files: { 'SKILL.md': md('a', 'other: x') } }), /no description/);
  assert.match(wrong({ name: 'a', files: { 'SKILL.md': md('a'), '../escape.md': 'x' } }), /not a plain relative path/);
  assert.match(wrong({ name: 'a', files: { 'SKILL.md': md('a'), reference: 'x', 'reference/sources.md': 'y' } }), /reference is both a file and a folder/);
  assert.match(skillProblems([{ name: 'a', files: { 'SKILL.md': md('a') } }, { name: 'a', files: { 'SKILL.md': md('a') } }]).join(';'), /given twice/);
  assert.match(wrong({ name: 'a', files: { 'SKILL.md': md('a'), 'big.md': 'x'.repeat(1024 * 1024) } }), /more than 1048576/);
});

// A case-insensitive filesystem (macOS, Windows) takes two paths that differ only in case for one file: the later write
// replaces the earlier, so a skill's SKILL.md could be served with another file's text.
const casefoldMd = '---\nname: a\ndescription: d\n---\nbody\n';
const casefoldProblems = async (files) => (await import('@parcha/agentrun-kernel')).skillProblems([{ name: 'a', files }]).join('; ');
const casefoldRefused = [
  ['SKILL.md, then skill.md', { 'SKILL.md': casefoldMd, 'skill.md': 'raw' }, /"SKILL\.md" and "skill\.md" differ only in case/],
  ['skill.md, then SKILL.md', { 'skill.md': 'raw', 'SKILL.md': casefoldMd }, /"skill\.md" and "SKILL\.md" differ only in case/],
  ['SKILL.md, then Skill.md', { 'SKILL.md': casefoldMd, 'Skill.md': 'raw' }, /"SKILL\.md" and "Skill\.md" differ only in case/],
  ['Skill.md, then SKILL.md', { 'Skill.md': 'raw', 'SKILL.md': casefoldMd }, /"Skill\.md" and "SKILL\.md" differ only in case/],
  ['SKILL.md, then SKILL.MD', { 'SKILL.md': casefoldMd, 'SKILL.MD': 'raw' }, /"SKILL\.md" and "SKILL\.MD" differ only in case/],
  ['SKILL.MD, then SKILL.md', { 'SKILL.MD': 'raw', 'SKILL.md': casefoldMd }, /"SKILL\.MD" and "SKILL\.md" differ only in case/],
  ['any two paths, not only SKILL.md', { 'SKILL.md': casefoldMd, 'reference/Notes.md': 'x', 'Reference/notes.md': 'y' }, /"reference\/Notes\.md" and "Reference\/notes\.md" differ only in case/],
  ['a file and a folder that differ only in case', { 'SKILL.md': casefoldMd, Reference: 'x', 'reference/sources.md': 'y' }, /Reference is both a file and a folder/],
  ['a file and a folder that differ only in case, a folder down', { 'SKILL.md': casefoldMd, 'a/REF': 'x', 'a/ref/y.md': 'y' }, /a\/REF is both a file and a folder/],
];
for (const [why, files, problem] of casefoldRefused) {
  test(`skillProblems refuses two paths that differ only in case: ${why}`, async () => {
    assert.match(await casefoldProblems(files), problem);
  });
}

// A SKILL.md anywhere but the skill's top folder has no use in a skill, and is the shape a loader could take for a skill
// of its own: refused in any case, beside a top-level SKILL.md that is fine.
for (const nested of ['sub/SKILL.md', 'sub/skill.md', 'a/b/Skill.md', 'a/b/skill.md']) {
  test(`skillProblems refuses a nested ${nested}, beside the top-level SKILL.md`, async () => {
    assert.match(await casefoldProblems({ 'SKILL.md': casefoldMd, [nested]: 'raw' }), new RegExp(`"${nested.replaceAll('.', '\\.')}" is named SKILL\\.md, which only the skill's top folder holds`));
  });
}

test('skillProblems takes SKILL.md alone, and folders that differ only in case holding different files', async () => {
  assert.equal(await casefoldProblems({ 'SKILL.md': casefoldMd }), '');
  assert.equal(await casefoldProblems({ 'SKILL.md': casefoldMd, 'Reference/a.md': 'x', 'reference/b.md': 'y', 'reference/skill-notes.md': 'z' }), '');
});

test('skillProblems takes two files of one name in different folders', async () => {
  assert.equal(await casefoldProblems({ 'SKILL.md': casefoldMd, 'a/x.md': '1', 'b/x.md': '2' }), '');
});

// Windows drops the dots at the end of a file or folder name when a path is opened without the \\?\ prefix, so
// SKILL.md. there is SKILL.md, and ref./a.md is ref/a.md: refused, whatever writes the files.
for (const dotted of ['SKILL.md.', 'skill.md..', 'ref.md.', 'ref./a.md']) {
  test(`skillProblems refuses ${dotted}, a name that ends in a dot`, async () => {
    assert.match(await casefoldProblems({ 'SKILL.md': casefoldMd, 'ref.md': 'x', [dotted]: 'raw' }), new RegExp(`"${dotted.replaceAll('.', '\\.')}" has a file or folder name ending in "\\.", which Windows drops`));
  });
}

test('skillProblems refuses . and .. parts as not a plain relative path, and as nothing else', async () => {
  for (const path of ['.', '..', './a.md', 'a/./b.md', 'a/../b.md', '../escape.md']) {
    assert.equal(await casefoldProblems({ 'SKILL.md': casefoldMd, [path]: 'raw' }), `the skill a's file ${JSON.stringify(path)} is not a plain relative path`);
  }
});
