#!/usr/bin/env node
// The Python projects the release publishes to PyPI after the npm packages (PROJECTS): the client, parcha-agentrun (python/),
// and the connector, parcha-agentrun-connector (connector/). Each has a version line of its own, as @parcha/agentrun has
// (docs/releasing.md): a plain x.y.z, the client's above 0.2.1, the old hosted SDK PyPI already holds under its name. pip
// installs the highest final release, so a pre-release (0.3.0b1) would leave `pip install parcha-agentrun` on 0.2.1: no line
// has one. Between its releases the connector may sit at a development or pre-release version (0.1.11.dev0): nothing at such a
// version is published, so the release leaves the connector out (a notice, publish=false) and publishes the client alone. The
// client has no such state: its version is always a release. The release builds each sdist and wheel with `python -m build`, and
// this script checks them before anything is uploaded:
//   node scripts/python-release.mjs [--project python|connector] --verify DIST [--python PYTHON]
//       the project (its name, version, classifiers, LICENSE and NOTICE), DIST's sdist and wheel against this tree's project
//       directory, file for file, `twine check --strict`, and the wheel installed in a clean venv whose smoke runs with no
//       network; writes .release/<project>-plan.json, the files' SHA-256, as evidence: the release job retains it with the
//       archives it uploads
//   node scripts/python-release.mjs [--project python|connector] --on-pypi DIST [--python PYTHON]
//       whether this version is on PyPI already: publish=true on PyPI's 404; publish=false when its wheel there carries DIST's
//       wheel's package files byte for byte (a re-run publishes nothing twice); a version there with other contents, any
//       other answer and any network failure stop the release. Written to $GITHUB_OUTPUT when it is set
// For a project that may wait (the connector) at a development or pre-release version, both say so, write publish=false and exit 0.
// --project defaults to python. PYTHON (default python3) needs twine for --verify. The script uploads nothing: the release
// workflow's trusted-publishing step does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { pythonVersionOf } from './changes.mjs';
import { isMain } from './is-main.mjs';

const exec = promisify(execFile);
export const PYTHON_NAME = 'parcha-agentrun';
/** The highest version PyPI holds from the old hosted SDK: the client's line is above it. */
export const PYPI_FLOOR = '0.2.1';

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

/** What the release publishes to PyPI, by --project: each project's directory, its distribution and import names, where its
 *  package sits under the directory (`src`), the files its sdist carries beside the package and the Python sources of the
 *  directories it carries whole (`sdistTrees`: the connector's in-tree build backend and its tests), the licence files that must be
 *  the repository root's (the rest are the project's own), the version its line starts above (`floor`, or none), and its
 *  clean-venv smoke. The client depends on nothing and installs with no index; the connector's dependencies come from PyPI,
 *  before its smoke refuses the network. A project that `waits` may sit at a development or pre-release version between its
 *  releases, and is then not released (unreleased()). */
export const PROJECTS = {
  python: { key: 'python', dir: 'python', name: PYTHON_NAME, module: 'agentrun', src: '', files: ['pyproject.toml', 'README.md', 'LICENSE', 'NOTICE'], sdistTrees: [], rootLicences: ['LICENSE', 'NOTICE'], floor: PYPI_FLOOR, dependencies: false, smoke: CLIENT_SMOKE },
  connector: { key: 'connector', dir: 'connector', name: 'parcha-agentrun-connector', module: 'agentrun_connector', src: 'src', files: ['pyproject.toml', 'README.md', 'LICENSE', 'NOTICE', 'PROVENANCE.md'], sdistTrees: ['build_support', 'tests'], rootLicences: ['LICENSE'], floor: null, dependencies: true, smoke: CONNECTOR_SMOKE, waits: true },
};
/** A project's normalized file name stem (PEP 625 and the wheel spec), and where its package sits under its directory. */
const stem = project => project.name.replace(/-/g, '_');
const packagePath = project => (project.src ? `${project.src}/${project.module}` : project.module);
const DO_NOT_UPLOAD = 'Private :: Do Not Upload';
// A canonical PEP 440 public release of three parts, with no pre-, post-, dev- or local segment.
const PLAIN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// A canonical PEP 440 development or pre-release of an x.y.z: a pre segment (a, b or rc and a number), a .dev segment, or both.
const WAITING = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:(?:a|b|rc)(0|[1-9]\d*)(?:\.dev(0|[1-9]\d*))?|\.dev(0|[1-9]\d*))$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Refuses a version off a project's line: not a canonical x.y.z, or not above its floor. */
export function checkPythonVersion(version, project = PROJECTS.python) {
  assert.ok(typeof version === 'string' && PLAIN.test(version), `${project.name}'s version ${JSON.stringify(version)} is not a PEP 440 x.y.z: its line, like @parcha/agentrun's, is plain releases, and pip passes over a pre-release, which would leave pip install on ${project.floor ?? 'its last final release'}`);
  if (!project.floor) return;
  const [given, floor] = [version, project.floor].map(text => text.split('.').map(Number));
  const above = given[0] !== floor[0] ? given[0] > floor[0] : given[1] !== floor[1] ? given[1] > floor[1] : given[2] > floor[2];
  assert.ok(above, `${project.name}'s version ${version} must be above ${project.floor}, the old hosted SDK PyPI already holds: pip installs the highest`);
}

/** Whether a project's version means it is not released this run: true for a project that `waits` at a canonical development or
 *  pre-release version (0.1.11.dev0, 0.2.0rc1), false otherwise. Any other version is for checkPythonVersion to judge. */
export const unreleased = (version, project = PROJECTS.python) => Boolean(project.waits) && typeof version === 'string' && WAITING.test(version);

const optional = path => readFile(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

/** The project the release publishes, checked: its name, its version line, no Do-Not-Upload classifier, the version its package
 *  says, and the root's LICENSE (and the client's NOTICE) beside it (they go into the sdist and the wheel). A project not
 *  released this run (unreleased()) is checked for its name alone and comes back with `released: false`. */
export async function checkPythonProject(root, project = PROJECTS.python) {
  const { dir } = project;
  const text = await readFile(join(root, dir, 'pyproject.toml'), 'utf8');
  const name = /^\[project\][\s\S]*?^name\s*=\s*"([^"]*)"/m.exec(text)?.[1];
  assert.equal(name, project.name, `${dir}/pyproject.toml names ${name}, not ${project.name}`);
  const version = pythonVersionOf(text);
  if (unreleased(version, project)) return { name, version, released: false };
  checkPythonVersion(version, project);
  assert.ok(!text.includes(DO_NOT_UPLOAD), `${dir}/pyproject.toml still holds the classifier "${DO_NOT_UPLOAD}": PyPI refuses it, and it said the package was held`);
  const initPath = `${dir}/${packagePath(project)}/__init__.py`;
  const init = String(await optional(join(root, initPath)) ?? '');
  const declared = /^__version__\s*=\s*"([^"]*)"/m.exec(init)?.[1];
  if (declared !== undefined) assert.equal(declared, version, `${initPath} says __version__ ${declared}; ${dir}/pyproject.toml says ${version}`);
  for (const file of project.rootLicences) {
    const rooted = await optional(join(root, file));
    if (rooted === null) continue;
    const beside = await optional(join(root, dir, file));
    assert.ok(beside !== null && beside.equals(rooted), `${dir}/${file} is not the root ${file}: the sdist and the wheel carry it`);
  }
  for (const file of ['LICENSE', 'NOTICE']) assert.ok(await optional(join(root, dir, file)) !== null, `${dir}/${file} is missing: the sdist and the wheel carry it`);
  return { name, version, released: true };
}

/** Every file under `directory`, by its path relative to `base`, with its SHA-256; bytecode left out. */
async function treeFiles(directory, base) {
  const found = new Map();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    if (entry.isDirectory()) for (const [name, hash] of await treeFiles(path, base)) found.set(name, hash);
    else if (entry.isFile()) found.set(relative(base, path).split('\\').join('/'), sha256(await readFile(path)));
  }
  return found;
}

/** An sdist's or a wheel's members, by name, with their SHA-256, read with Python's own tarfile and zipfile. */
async function archiveMembers(file, python) {
  const script = `
import hashlib, json, sys, tarfile, zipfile
path = sys.argv[1]
members = {}
if path.endswith(".whl"):
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            if not info.is_dir(): members[info.filename] = hashlib.sha256(archive.read(info)).hexdigest()
else:
    with tarfile.open(path, "r:gz") as archive:
        for info in archive.getmembers():
            if info.isfile(): members[info.name] = hashlib.sha256(archive.extractfile(info).read()).hexdigest()
print(json.dumps(members))
`;
  return new Map(Object.entries(JSON.parse((await exec(python, ['-I', '-c', script, file], { maxBuffer: 64 * 1024 * 1024 })).stdout)));
}

/** DIST's sdist and wheel, checked to be this tree's project at its version: exactly the two files the version names, each
 *  carrying every file of its package byte for byte and no other, the sdist its project files (pyproject, README, LICENSE,
 *  NOTICE) too. Returns the plan: the version and each file's SHA-256. */
export async function checkPythonDist(root, dist, python = 'python3', project = PROJECTS.python) {
  const { name, version, released } = await checkPythonProject(root, project);
  assert.ok(released, `${name} ${version} is not released this run: there is nothing of it to check`);
  const { dir, module } = project;
  const base = `${stem(project)}-${version}`;
  const sdist = `${base}.tar.gz`;
  const wheel = `${base}-py3-none-any.whl`;
  const present = (await readdir(dist, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name).sort();
  assert.deepEqual(present, [wheel, sdist].sort(), `${dist}: expected exactly ${sdist} and ${wheel}, this tree's version; found ${present.join(', ') || 'nothing'}`);
  const packageDir = join(root, dir, packagePath(project));
  // The package's files by their path in the wheel (from the import root) and in the sdist (from the project directory).
  const inWheel = await treeFiles(packageDir, join(root, dir, project.src));
  const inSdist = await treeFiles(packageDir, join(root, dir));
  const files_ = new Map(await Promise.all(project.files.map(async file => [file, sha256(await readFile(join(root, dir, file)).catch(() => Buffer.from('')))])));
  // The directories the sdist carries whole, by their Python sources (what the connector's backend puts in): every one there,
  // byte for byte, and none the tree does not have.
  const trees = new Map();
  for (const tree of project.sdistTrees) {
    for (const [path, hash] of await treeFiles(join(root, dir, tree), join(root, dir))) if (path.endsWith('.py')) trees.set(path, hash);
  }
  const same = (file, members, at, expected, tree, prefix) => {
    for (const [path, hash] of expected) {
      assert.ok(members.has(`${at}${path}`), `${file} is missing ${path}`);
      assert.equal(members.get(`${at}${path}`), hash, `${file}: ${path} is not this tree's ${dir}/${path}`);
    }
    for (const member of members.keys()) {
      const path = member.slice(at.length);
      if (member.startsWith(`${at}${prefix}/`)) assert.ok(tree.has(path), `${file} holds ${path}, which this tree's ${dir}/${packagePath(project)} does not`);
    }
  };
  const members = await archiveMembers(join(dist, wheel), python);
  same(wheel, members, '', inWheel, inWheel, module);
  // The licence files the wheel packages (PEP 639): the root's where the project must carry the root's, else the project's
  // own, byte for byte.
  for (const file of ['LICENSE', 'NOTICE']) {
    const fromRoot = project.rootLicences.includes(file);
    const expected = await optional(fromRoot ? join(root, file) : join(root, dir, file));
    if (expected === null) continue;
    const at = `${base}.dist-info/licenses/${file}`;
    assert.ok(members.has(at), `${wheel} is missing ${at}`);
    assert.equal(members.get(at), sha256(expected), `${wheel}: ${at} is not ${fromRoot ? `the root ${file}` : `${dir}/${file}`}`);
  }
  const sdistMembers = await archiveMembers(join(dist, sdist), python);
  same(sdist, sdistMembers, `${base}/`, new Map([...inSdist, ...files_, ...trees]), inSdist, packagePath(project));
  for (const tree of project.sdistTrees) {
    for (const member of sdistMembers.keys()) {
      const path = member.slice(`${base}/`.length);
      if (path.startsWith(`${tree}/`)) assert.ok(trees.has(path), `${sdist} holds ${path}, which this tree's ${dir}/${tree} does not`);
    }
  }
  const files = [];
  for (const filename of [wheel, sdist].sort()) files.push({ filename, sha256: sha256(await readFile(join(dist, filename))) });
  return { name, version, files };
}

/** `twine check --strict` on DIST's files, then the wheel installed into a clean venv (with no index, or with its dependencies
 *  from PyPI for a project that has them), whose smoke imports the installed package (not this tree's), checks its version
 *  and runs the project's own smoke, all with every connection refused. */
async function verifyInstall(dist, plan, python, project = PROJECTS.python) {
  const paths = plan.files.map(file => join(dist, file.filename));
  console.log((await exec(python, ['-m', 'twine', 'check', '--strict', ...paths])).stdout.trim());
  const venv = await mkdtemp(join(tmpdir(), `${project.name}-venv-`));
  try {
    await exec(python, ['-m', 'venv', venv]);
    const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', 'python');
    const wheel = paths.find(path => path.endsWith('.whl'));
    const index = project.dependencies ? ['--only-binary', ':all:'] : ['--no-index', '--no-deps'];
    await exec(bin, ['-m', 'pip', 'install', ...index, '--disable-pip-version-check', '--quiet', wheel], { maxBuffer: 16 * 1024 * 1024 });
    const smoke = `
import json, socket, sys
def refused(*args, **kwargs):
    raise AssertionError("the smoke tried the network")
socket.socket.connect = refused
socket.create_connection = refused
socket.getaddrinfo = refused
import importlib, importlib.metadata
${project.module} = importlib.import_module(${JSON.stringify(project.module)})
version = sys.argv[1]
assert importlib.metadata.version(${JSON.stringify(project.name)}) == version
assert ${project.module}.__version__ == version, ${project.module}.__version__
assert "site-packages" in ${project.module}.__file__, ${project.module}.__file__
result = {"installed": version}
${project.smoke}
result["network"] = "refused"
print(json.dumps(result))
`;
    return JSON.parse((await exec(bin, ['-I', '-c', smoke, plan.version], { cwd: venv })).stdout.trim());
  } finally {
    await rm(venv, { recursive: true, force: true });
  }
}

/** Whether this version is on PyPI, and if so whether it is this tree's: 'absent' on PyPI's 404, 'same' when the wheel it
 *  holds carries the freshly built wheel's package files (agentrun/, agentrun_connector/) byte for byte. A version on PyPI with other contents throws: a
 *  change merged without a version bump would otherwise be skipped, and pip would never get it. The published wheel is
 *  fetched over https only, and its SHA-256 checked against the digest PyPI's JSON API gives. Any other answer, and any
 *  network failure, throws: nothing here is ever read as a skip. */
export async function publishedState(version, builtWheel, python = 'python3', fetchImpl = fetch, project = PROJECTS.python) {
  const { name: PYTHON_NAME, module } = project;
  const bump = `bump ${project.dir}/pyproject.toml's version`;
  const response = await fetchImpl(`https://pypi.org/pypi/${PYTHON_NAME}/${version}/json`, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return 'absent';
  assert.equal(response.status, 200, `PyPI answered ${response.status} for ${PYTHON_NAME} ${version}: not published, not skipped`);
  const wheelName = basename(builtWheel);
  const entry = ((await response.json())?.urls ?? []).find(file => file?.packagetype === 'bdist_wheel' && file?.filename === wheelName);
  assert.ok(entry, `${PYTHON_NAME} ${version} is on PyPI with no ${wheelName} to compare: ${bump}`);
  assert.ok(typeof entry.url === 'string' && entry.url.startsWith('https://'), `PyPI names ${wheelName} at a URL that is not https: not fetched`);
  const digest = entry.digests?.sha256;
  assert.ok(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest), `PyPI gives no SHA-256 for ${wheelName}: not compared, not skipped`);
  const download = await fetchImpl(entry.url, { signal: AbortSignal.timeout(120_000) });
  assert.equal(download.status, 200, `PyPI's ${wheelName} answered ${download.status}: not compared, not skipped`);
  assert.ok(!download.url || download.url.startsWith('https://'), `PyPI's ${wheelName} came from a URL that is not https: not compared`);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(sha256(bytes), digest, `PyPI's ${wheelName} is not the file its digest names: not compared, not skipped`);
  const folder = await mkdtemp(join(tmpdir(), `${PYTHON_NAME}-published-`));
  try {
    await writeFile(join(folder, wheelName), bytes);
    const package_ = (members) => [...members].filter(([name]) => name.startsWith(`${module}/`)).sort(([a], [b]) => a.localeCompare(b));
    const published = package_(await archiveMembers(join(folder, wheelName), python));
    const built = package_(await archiveMembers(builtWheel, python));
    assert.deepEqual(published, built, `${PYTHON_NAME} ${version} is on PyPI with different contents: ${bump}`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  return 'same';
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const usage = 'Usage: node scripts/python-release.mjs [--project python|connector] --verify DIST [--python PYTHON] | [--project python|connector] --on-pypi DIST [--python PYTHON]';
  const { values } = parseArgs({ options: { verify: { type: 'string' }, python: { type: 'string' }, 'on-pypi': { type: 'string' }, project: { type: 'string', default: 'python' } } });
  const python = values.python ?? 'python3';
  const project = Object.hasOwn(PROJECTS, values.project) ? PROJECTS[values.project] : null;
  if (!project) throw new Error(`--project ${values.project} is not one of ${Object.keys(PROJECTS).join(', ')}\n${usage}`);
  const planFile = `.release/${project.key}-plan.json`;
  if (values.verify || values['on-pypi']) {
    const { name, version, released } = await checkPythonProject(root, project);
    if (!released) {
      const say = `${name} ${version} is a development or pre-release version: it is not released this run, and nothing of it is checked or uploaded.`;
      console.log(process.env.GITHUB_ACTIONS === 'true' ? `::notice title=${name} not released::${say}` : say);
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'publish=false\n');
      return;
    }
  }
  if (values.verify) {
    const dist = resolve(values.verify);
    const plan = await checkPythonDist(root, dist, python, project);
    console.log(`${plan.name} ${plan.version}: the sdist and wheel are this tree's ${project.dir}/, file for file`);
    const smoke = await verifyInstall(dist, plan, python, project);
    console.log(`Clean venv: ${JSON.stringify(smoke)}`);
    await mkdir(join(root, '.release'), { recursive: true });
    await writeFile(join(root, planFile), `${JSON.stringify({ ...plan, smoke }, null, 2)}\n`);
    for (const file of plan.files) console.log(`${file.sha256}  ${file.filename}`);
    console.log(`Python release checks passed for ${plan.name}. Plan: ${planFile}. Nothing was uploaded.`);
  } else if (values['on-pypi']) {
    const dist = resolve(values['on-pypi']);
    const { version } = await checkPythonProject(root, project);
    const state = await publishedState(version, join(dist, `${stem(project)}-${version}-py3-none-any.whl`), python, fetch, project);
    console.log(state === 'same' ? `${project.name} ${version} is on PyPI already, with this tree's ${project.module}/: it is not published again.` : `${project.name} ${version} is not on PyPI: the release publishes it.`);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `publish=${state === 'same' ? 'false' : 'true'}\n`);
  } else {
    throw new Error(usage);
  }
}

if (isMain(import.meta)) await main();
