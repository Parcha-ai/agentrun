#!/usr/bin/env node
// The Python projects' clean-venv smoke (docs/releasing.md): the release's wheel installed into a fresh venv by its SHA-256
// (pip --require-hashes: the client with no index, the connector's dependencies as wheels from the hash-pinned
// scripts/python-release/connector-smoke-requirements.txt), then a smoke that imports the installed package, checks its
// version and runs the project's own check with every connection refused.
//   node scripts/python-release-smoke.mjs [--project python|connector] --dist DIR --sums FILE [--requirements FILE] [--python PYTHON]
//       DIR's one wheel, at the SHA-256 FILE (sha256sum's format) names for it; FILE's paths may be relative, only the wheel's
//       name is matched. --requirements is the connector's dependency set (default: this tree's file beside this script).
// Node's built-ins and scripts/is-main.mjs only: the release's pypi-smoke job runs this file from the build job's artifact
// (is-main.mjs copied beside it), with no checkout and no token, and python-release.mjs --verify runs it on a local build.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isMain } from './is-main.mjs';

const exec = promisify(execFile);

// The client's smoke: it constructs a client and has a usage error refused.
const CLIENT_SMOKE = `
client = agentrun.AgentRun(base_url="https://agentrun.example.com/v2", api_key="test-key")
try:
    client.runs.get("..")
except agentrun.AgentRunUsage as error:
    usage = error.kind
else:
    raise AssertionError("a .. path argument was not refused")
assert "test-key" not in repr(client)
result.update({"client": True, "usage": usage})
`;
// The connector's smoke: its one console script names its entry point, and that entry point answers --help.
const CONNECTOR_SMOKE = `
import contextlib, io
scripts = [entry for entry in importlib.metadata.entry_points(group="console_scripts") if entry.dist.name == "parcha-agentrun-connector"]
assert [(entry.name, entry.value) for entry in scripts] == [("agentrun-connector", "agentrun_connector.cli:main")], scripts
out = io.StringIO()
with contextlib.redirect_stdout(out):
    try:
        scripts[0].load()(["--help"])
    except SystemExit as exit:
        assert exit.code == 0, exit.code
assert out.getvalue().startswith("usage: agentrun-connector"), out.getvalue()[:200]
result.update({"script": "agentrun-connector", "help": True})
`;

/** Each project's smoke, by --project: its distribution and import names, and the hash-pinned dependency set its wheel is
 *  installed with (null: it depends on nothing and installs with no index). */
export const SMOKES = {
  python: { name: 'parcha-agentrun', module: 'agentrun', requirements: null, smoke: CLIENT_SMOKE },
  connector: { name: 'parcha-agentrun-connector', module: 'agentrun_connector', requirements: 'connector-smoke-requirements.txt', smoke: CONNECTOR_SMOKE },
};
/** This tree's hash-pinned requirements, beside this script. */
export const REQUIREMENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'python-release');

/** The pip arguments that install `wheel` (at `sha256`) with `requirements`' text beside it, every file by its hash. */
export function installArgs(requirementsFile, smoke) {
  const index = smoke.requirements ? ['--only-binary', ':all:'] : ['--no-index'];
  return ['-m', 'pip', 'install', '--require-hashes', ...index, '--disable-pip-version-check', '--quiet', '-r', requirementsFile];
}

/** The wheel installed into a clean venv by its SHA-256 (and the connector's dependencies by theirs), then the smoke, which
 *  imports the installed package (not a tree's), checks its version and runs the project's own check, all with every
 *  connection refused. Answers the smoke's JSON. */
export async function smokeInstall({ project = 'python', wheel, sha256, version, python = 'python3', requirements }) {
  const smoke = SMOKES[project];
  assert.ok(smoke, `--project ${project} is not one of ${Object.keys(SMOKES).join(', ')}`);
  assert.match(sha256, /^[0-9a-f]{64}$/, `${basename(wheel)} has no SHA-256 to install it by`);
  const venv = await mkdtemp(join(tmpdir(), `${smoke.name}-venv-`));
  try {
    const pinned = smoke.requirements ? await readFile(requirements ?? join(REQUIREMENTS_DIR, smoke.requirements), 'utf8') : '';
    const file = join(venv, 'requirements.txt');
    await writeFile(file, `${pinned}\n${smoke.name} @ ${pathToFileURL(resolve(wheel)).href} --hash=sha256:${sha256}\n`);
    await exec(python, ['-m', 'venv', join(venv, 'env')]);
    const bin = join(venv, 'env', process.platform === 'win32' ? 'Scripts' : 'bin', 'python');
    await exec(bin, installArgs(file, smoke), { maxBuffer: 16 * 1024 * 1024 });
    const code = `
import json, socket, sys
def refused(*args, **kwargs):
    raise AssertionError("the smoke tried the network")
socket.socket.connect = refused
socket.create_connection = refused
socket.getaddrinfo = refused
import importlib, importlib.metadata
${smoke.module} = importlib.import_module(${JSON.stringify(smoke.module)})
version = sys.argv[1]
assert importlib.metadata.version(${JSON.stringify(smoke.name)}) == version
assert ${smoke.module}.__version__ == version, ${smoke.module}.__version__
assert "site-packages" in ${smoke.module}.__file__, ${smoke.module}.__file__
result = {"installed": version}
${smoke.smoke}
result["network"] = "refused"
print(json.dumps(result))
`;
    return JSON.parse((await exec(bin, ['-I', '-c', code, version], { cwd: venv })).stdout.trim());
  } finally {
    await rm(venv, { recursive: true, force: true });
  }
}

/** DIR's one wheel of `project`, its version (from its name) and the SHA-256 the sums file names for it. */
export async function wheelOf(project, dist, sums) {
  const stem = SMOKES[project].name.replace(/-/g, '_');
  const wheels = (await readdir(dist)).filter(name => name.endsWith('.whl'));
  assert.equal(wheels.length, 1, `${dist} holds one wheel, not ${wheels.length}`);
  const [name] = wheels;
  const version = new RegExp(`^${stem}-([^-]+)-py3-none-any\\.whl$`).exec(name)?.[1];
  assert.ok(version, `${name} is not a ${SMOKES[project].name} wheel`);
  const listed = (await readFile(sums, 'utf8')).split('\n').map(line => /^([0-9a-f]{64}) [ *](.+)$/.exec(line)).filter(match => match && basename(match[2]) === name);
  assert.equal(listed.length, 1, `${sums} names ${name} once, not ${listed.length} times`);
  return { wheel: join(dist, name), version, sha256: listed[0][1] };
}

async function main() {
  const { values } = parseArgs({ options: { project: { type: 'string', default: 'python' }, dist: { type: 'string' }, sums: { type: 'string' }, requirements: { type: 'string' }, python: { type: 'string', default: 'python3' } } });
  if (!values.dist || !values.sums) throw new Error('Usage: node scripts/python-release-smoke.mjs [--project python|connector] --dist DIR --sums FILE [--requirements FILE] [--python PYTHON]');
  assert.ok(Object.hasOwn(SMOKES, values.project), `--project ${values.project} is not one of ${Object.keys(SMOKES).join(', ')}`);
  const found = await wheelOf(values.project, resolve(values.dist), resolve(values.sums));
  const result = await smokeInstall({ project: values.project, ...found, python: values.python, requirements: values.requirements && resolve(values.requirements) });
  console.log(`Clean venv, ${basename(found.wheel)} at ${found.sha256}: ${JSON.stringify(result)}`);
}

if (isMain(import.meta)) await main();
