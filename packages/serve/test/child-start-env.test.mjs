// A lint over the packages' shipped sources (packages/*/src, `testing` folders too; tests, fixtures and declarations
// left out): every child a package starts is given an environment that is a list of names, never its starter's whole
// environment, whose may hold the server's or the runner's secrets and the platform's variables.
//
// node:child_process is taken only by a static import, and each start function it gives (and each alias of one: a rename,
// a destructuring of the namespace, a promisify) is only called, never passed on. Each call writes its options at the
// call (or in a const of its file), with no spread, and names `env`; `env` is a call of a builder that picks names
// (ENV_BUILDERS, each with why), an object whose every name is written out (a spread in it, one of those), or a const of
// the file (or a field of its class) that is one. The calls that are not, by file, are listed with why (BY_HAND); the
// list only shrinks: a new one, or a listed one gone, fails. A Worker is no child: a thread of the same process, it holds
// that process's memory and environment whatever its `env`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

/** The packages' shipped source files: .ts, .mts and .mjs under each package's src (its `testing` folders too). */
function sources() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (!/^(node_modules|dist|test|tests|__tests__|fixtures)$/.test(name)) walk(path); }
      else if (/\.(ts|mts|mjs)$/.test(name) && !/\.(test|spec)\.|\.d\.ts$/.test(name)) files.push(path);
    }
  };
  for (const pkg of readdirSync(PACKAGES).filter((one) => !one.startsWith("."))) {
    try { if (statSync(join(PACKAGES, pkg, "src")).isDirectory()) walk(join(PACKAGES, pkg, "src")); } catch { /* a package with no src */ }
  }
  return files.map((path) => ({ file: relative(PACKAGES, path), source: ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true) }));
}

/** The functions that build a child's environment by picking names from another, each with the files that may define it
 *  and what it picks. A call of one, defined in one of its files (or imported from one), is an `env` the lint takes. */
const ENV_BUILDERS = {
  helperEnv: [["serve/src/helper-env.ts"], "PATH, the locale and TMPDIR"],
  openerEnv: [["serve/src/helper-env.ts"], "what open and xdg-open, and the browser they start, read"],
  npmEnv: [["serve/src/harness-install.ts"], "what npm reads and npm's own settings, less any secret's name"],
  childEnv: [["run-adapters-acp/src/host/child.ts", "run-adapters-claude-agent/src/host/machine.ts", "run-adapters-codex/src/host/machine.ts", "serve/src/harness-opencode/host/server.ts", "computer/src/child-env.ts", "serve/src/runner/run-child-host.ts"], "a harness host's INHERITED_ENV and what its caller names; the computer's, the names it is given; a run's, run-env.ts' list"],
  dockerEnv: [["computer/src/child-env.ts"], "DOCKER_ENV_NAMES"],
  chromeEnv: [["computer/src/child-env.ts"], "CHROME_ENV_NAMES"],
  adbEnv: [["computer/src/child-env.ts"], "ADB_ENV_NAMES"],
  goEnv: [["computer/src/conformance/drift-daemon.ts"], "Go's build settings"],
  loginUser: [["run-adapters-claude-agent/src/login-user.ts"], "USER and LOGNAME, the account's name"],
  signInEnv: [["run-adapters-claude-agent/src/login.ts"], "the CLI's config and credential folders"],
  loginEnv: [["run-adapters-claude-agent/src/login.ts"], "the CLI's credential and profile folders"],
};

/** The functions that rename the names of the environment they are given (their first argument) and add none, each with
 *  the files that may define it and why. A call of one, defined in one of its files (or imported from one), is an `env`
 *  the lint takes where its first argument is one. */
const ENV_WRAPPERS = {
  watchedEnv: [["run-adapters/src/host/parent-death.ts"], "the parent watch's: under its shim, Node's start-up names (and any already under the shim's prefix) under one prefix more, which the shim takes off for the child"],
};

/** Each workspace package's name, to its folder under packages/. */
const PACKAGE_DIRS = new Map(readdirSync(PACKAGES).flatMap((dir) => {
  try { return [[JSON.parse(readFileSync(join(PACKAGES, dir, "package.json"), "utf8")).name, dir]]; } catch { return []; }
}));

/** Whether `call` calls a function of `table` (default ENV_BUILDERS) where one of its files defines it: `source` (file
 *  `file`) is one, or it imports the name from one, or from the package one is in. */
function builds(file, source, call, table = ENV_BUILDERS) {
  const target = unwrap(call.expression);
  if (!ts.isIdentifier(target)) return false;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    if (!clause?.namedBindings || clause.isTypeOnly || !ts.isNamedImports(clause.namedBindings)) continue;
    const binding = clause.namedBindings.elements.find((element) => !element.isTypeOnly && element.name.text === target.text);
    if (!binding) continue;
    const [files] = table[(binding.propertyName ?? binding.name).text] ?? [];
    if (!files) return false;
    const spec = statement.moduleSpecifier.text;
    if (spec.startsWith(".")) return files.some((one) => one.replace(/\.ts$/, "") === join(dirname(file), spec).replace(/\.js$/, ""));
    const pkg = PACKAGE_DIRS.get(/^(@[^/]+\/[^/]+|[^/]+)/.exec(spec)?.[1]);
    return files.some((one) => one.startsWith(`${pkg}/`));
  }
  return table[target.text]?.[0].includes(file) ?? false;
}

/** The starts whose `env` the lint can't resolve, by file, each with why. Only shrinks. */
const BY_HAND = {
  "computer/src/local-supervisor.ts": [1, "Chrome inherits the local browser's supervisor's environment, which the provider already cut to what Chrome reads (local-chrome.ts chromeEnv, CHROME_ENV_NAMES)"],
  "pi-browser/src/providers/cdp.ts": [2, "the library's own local-Chrome provider, which agentrun does not start (it inherits its caller's environment), and taskkill on Windows"],
  "run-adapters/src/host/parent-watch.ts": [1, "the watcher a harness's process is wrapped in hands it the environment the watcher was started with, which its starter set"],
  "run-adapters/src/host/pinned-binary.ts": [2, "its options come from runOptions, which sets env: probe.env"],
  "run-adapters-claude-agent/src/testing/fake-sdk.ts": [1, "a test fake of Claude Code's CLI, in a code string: it runs a Bash command with the CLI's environment, as the CLI does, which is what the tests that use it check"],
  "computer/src/docker/image.ts": [1, "run(docker, env): its callers (ensureImage) pass the provider's, which docker.ts made with dockerEnv"],
  "dsl/src/recovery/testing/crash-sweep.ts": [1, "the DSL's crash sweep, a testing tool: the child under test gets the sweeper's environment and its options', as a test's own child"],
  "run-adapters-claude-agent/src/login.ts": [1, "the sign-in's display variables, picked from its caller's by a list written there (DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, BROWSER)"],
  "serve/src/native/discovery.ts": [1, "a native harness's metadata: the person's own installed CLI on their own machine (server.ts refuses native where the server serves others), with their environment, which it reads for its own login"],
  "serve/src/native/runtime.ts": [1, "a native harness's turn: the person's own installed CLI on their own machine, as above"],
  "serve/src/runner/conformance/harness.ts": [1, "the conformance command's runner process, which a developer's test starts: the runner under test, with that test's environment as a runner has its own"],
  "run-adapters-codex/src/state-seed.ts": [2, "the state seed's Codex (--version, then app-server): its one caller, makeStateSeed, gives stateSeedEnv, PATH and the seed's own folders written out"],
  "serve/src/harness-opencode/project-root.ts": [1, "git, run as OpenCode will run it: its one caller (harness.ts) gives OpenCode's own environment, host/server.ts childEnv"],
  "serve/src/runner/pane-jail.ts": [2, "a pane's CLI, jailed or not: its environment is its caller's (cli.env); the one caller, codex-attach.ts, writes every name out"],
  "serve/src/runner/pi-attach.ts": [1, "a pane's pi: every name written out but the model proxy's key's and the pane MCP's token's, whose names are consts of the start, and the pane bridge's two (pane-bridge.ts)"],
  "serve/src/runner/run-child-host.ts": [1, "a run's process under the subreaper shim: childEnv's list (run-env.ts), less the shim's own names and with perl's startup names renamed for the shim to give back (subreaper.ts subreaperEnv)"],
  "serve/src/workspace/local.ts": [1, "a workspace's exec: its caller gives the command's whole environment (options.env, checked to be names and strings), none of this process's"],
  "client/src/held-testing.ts": [1, "a test fake's command (FakeComputers, the computers SDK's): the launcher's test gives its environment as exec's env, over PATH and HOME written out; none of this process's but PATH"],
};

const STARTS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const CHILD = /^(node:)?child_process$/;
const line = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const unwrap = (node) => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression;
  return node;
};
const calleeName = (node) => (ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : undefined);

/** What `name`, used at `at`, holds: the initializer of the nearest declaration in a scope around it, or undefined where
 *  that is a parameter, a destructured name or one with no value. `this.<field>` (or `this.#field`): every value its class
 *  gives it, in its declaration or an assignment. */
function constsOf(source, name, at) {
  if (name.startsWith("this.")) {
    const field = name.slice(5);
    const found = [];
    const visit = (node) => {
      if (ts.isPropertyDeclaration(node) && node.name.getText(source) === field && node.initializer) found.push(node.initializer);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && node.left.name.getText(source) === field) found.push(node.right);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found.length ? found : undefined;
  }
  for (let scope = at?.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters?.some((parameter) => parameter.name.getText(source).split(/[^\w$]+/).includes(name))) return undefined;
    const statements = scope.statements ?? (ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : undefined);
    if (!statements) continue;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          return declaration.initializer && (declaration.parent.flags & ts.NodeFlags.Const) ? [declaration.initializer] : undefined;
        }
        if (!ts.isIdentifier(declaration.name) && declaration.name.getText(source).split(/[^\w$]+/).includes(name)) return undefined;
      }
    }
  }
  return undefined;
}

/** Why `expr`, as a child's `env`, is not a list of names; undefined where it is. */
function envProblem(file, source, expr, depth = 0) {
  const node = unwrap(expr);
  if (!node || depth > 6) return "an env the lint can't follow";
  if (ts.isCallExpression(node)) {
    if (builds(file, source, node)) return undefined;
    if (builds(file, source, node, ENV_WRAPPERS)) return node.arguments.length ? envProblem(file, source, node.arguments[0], depth + 1) : "a wrapper given no env";
    return `env from ${node.expression.getText(source).slice(0, 40)}(), not a builder of names`;
  }
  if (ts.isConditionalExpression(node)) return envProblem(file, source, node.whenTrue, depth + 1) ?? envProblem(file, source, node.whenFalse, depth + 1);
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) { const why = envProblem(file, source, property.expression, depth + 1); if (why) return `a spread of ${why}`; continue; }
      if (ts.isShorthandPropertyAssignment(property)) continue;
      if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) continue;
      return "a name not written out";
    }
    return undefined;
  }
  const held = ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword ? `this.${node.name.getText(source)}` : undefined;
  if (held) {
    if (held === "undefined") return "env: undefined, which inherits";
    const inits = constsOf(source, held, node);
    if (!inits) return `env ${held}, no fixed value here`;
    for (const init of inits) { const why = envProblem(file, source, init, depth + 1); if (why) return why; }
    return undefined;
  }
  return `env ${node.getText(source).slice(0, 40)}`;
}

const namesEnv = (property) => property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === "env";

/** Why a spread in a start's options may carry an `env`: undefined where it is objects written out with none. */
function spreadProblem(expr) {
  const node = unwrap(expr);
  if (node && ts.isConditionalExpression(node)) return spreadProblem(node.whenTrue) ?? spreadProblem(node.whenFalse);
  if (node && ts.isObjectLiteralExpression(node) && node.properties.every((property) => !ts.isSpreadAssignment(property) && property.name && !ts.isComputedPropertyName(property.name) && !namesEnv(property))) return undefined;
  return "a spread in its options that may hold env";
}

/** Why the options `expr` of a start give its child no list of names; undefined where they do. */
function optionsProblem(file, source, expr, depth = 0) {
  const node = unwrap(expr);
  if (!node || ts.isFunctionLike(node)) return "no options, so it inherits";
  if (ts.isIdentifier(node)) {
    const inits = constsOf(source, node.text, node);
    if (!inits || depth > 3) return `options ${node.text}, not written at the call`;
    for (const init of inits) { const why = optionsProblem(file, source, init, depth + 1); if (why) return why; }
    return undefined;
  }
  if (!ts.isObjectLiteralExpression(node)) return `options ${node.getText(source).slice(0, 40)}, not written at the call`;
  let env;
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) { const why = spreadProblem(property.expression); if (why) return why; continue; }
    if (property.name && ts.isComputedPropertyName(property.name)) return "a computed name in its options";
    if (namesEnv(property)) env = property;
  }
  if (!env) return "no env, so it inherits";
  return envProblem(file, source, ts.isShorthandPropertyAssignment(env) ? env.name : env.initializer);
}

/** Every start of `source` whose child gets no list of names, as "<line>:<function>: <why>". */
export function startsOf(file, source) {
  const found = [];
  const named = new Map();
  const spaces = new Set();
  const say = (node, fn, why) => found.push(`${line(source, node)}:${fn}: ${why}`);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause || statement.importClause.isTypeOnly) continue;
    const spec = statement.moduleSpecifier.text;
    const { name, namedBindings } = statement.importClause;
    if (CHILD.test(spec)) {
      if (name) spaces.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) spaces.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const element of namedBindings.elements) { const own = (element.propertyName ?? element.name).text; if (STARTS.has(own) && !element.isTypeOnly) named.set(element.name.text, own); }
    }
  }
  // Aliases: const run = cp.spawn / spawn, const { spawn } = cp, const run = promisify(execFile).
  const aliasOf = (init) => {
    const node = unwrap(init);
    if (!node) return undefined;
    if (ts.isIdentifier(node)) return named.get(node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && spaces.has(node.expression.text) && STARTS.has(node.name.text)) return node.name.text;
    if (ts.isCallExpression(node) && calleeName(node.expression) === "promisify" && node.arguments.length === 1) return aliasOf(node.arguments[0]);
    return undefined;
  };
  const aliasing = new Set();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) { const fn = aliasOf(node.initializer); if (fn) { named.set(node.name.text, fn); aliasing.add(node.initializer); } }
      else if (ts.isObjectBindingPattern(node.name) && ts.isIdentifier(unwrap(node.initializer)) && spaces.has(unwrap(node.initializer).text)) {
        for (const element of node.name.elements) { const own = (element.propertyName ?? element.name).getText(source); if (STARTS.has(own) && ts.isIdentifier(element.name)) named.set(element.name.text, own); }
        aliasing.add(node.initializer);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const visit = (node) => {
    // node:child_process taken any other way than a static import: require, createRequire, import(), a code string.
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && /\bchild_process\b/.test(node.text)) {
      const parent = node.parent;
      if (!((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node)) say(node, "child_process", "taken other than by a static import");
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process" && /^(binding|_linkedBinding)$/.test(node.name.text)) say(node, node.name.text, "process bindings start children with no options");
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && CHILD.test(node.moduleSpecifier.text)) say(node, "child_process", "passed on by an export");
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const fn = ts.isIdentifier(callee) ? named.get(callee.text)
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && spaces.has(callee.expression.text) && STARTS.has(callee.name.text) ? callee.name.text : undefined;
      if (fn) {
        if (node.arguments.some((arg) => ts.isSpreadElement(arg))) say(node, fn, "its arguments in a spread");
        else {
          const [, second, third] = node.arguments;
          const shell = fn === "exec" || fn === "execSync";
          const options = shell ? second : second && !ts.isObjectLiteralExpression(unwrap(second)) ? third : second;
          const why = optionsProblem(file, source, options);
          if (why) say(node, fn, why);
        }
      }
    }
    // A start, or the namespace, used other than as a call, an alias's value, or `ns.name`.
    if (ts.isIdentifier(node) && (named.has(node.text) || spaces.has(node.text))) {
      const parent = node.parent;
      const declares = (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isBindingElement(parent) || (ts.isVariableDeclaration(parent) && parent.name === node));
      const called = ts.isCallExpression(parent) && parent.expression === node;
      const member = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      const named_ = ts.isPropertyAccessExpression(parent) && parent.name === node || (ts.isPropertyAssignment(parent) && parent.name === node);
      const aliased = aliasing.has(node) || (ts.isCallExpression(parent) && aliasing.has(parent)) || (ts.isPropertyAccessExpression(parent) && aliasing.has(parent));
      const typed = ts.isTypeQueryNode(parent) || ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent);
      if (!declares && !called && !member && !named_ && !aliased && !typed) say(node, node.text, "passed on, not called");
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && spaces.has(node.expression.text) && STARTS.has(node.name.text)) {
      const parent = node.parent;
      if (!(ts.isCallExpression(parent) && parent.expression === node) && !aliasing.has(node)) say(node, node.name.text, "passed on, not called");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const SOURCES = sources();

test("every child a package starts gets an environment of listed names, but the few listed with why", () => {
  assert.ok(SOURCES.length > 500, `the packages' sources (${SOURCES.length})`);
  const found = {};
  for (const { file, source } of SOURCES) { const starts = startsOf(file, source); if (starts.length) found[file] = starts; }
  const over = Object.entries(found).filter(([file, starts]) => starts.length !== (BY_HAND[file]?.[0] ?? 0)).map(([file, starts]) => `${file}: ${starts.join("; ")}`);
  assert.deepEqual(over, [], "a start whose child's env is not a list of names (helper-env.ts helperEnv, a builder of ENV_BUILDERS, or an object of written names)");
  for (const [file, [count]] of Object.entries(BY_HAND)) assert.equal(found[file]?.length ?? 0, count, `${file} is listed with ${count} such starts: make the list match (it only shrinks)`);
});

const probe = (text) => startsOf("serve/src/probe.ts", ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true));

test("the lint's own cases: each way to start a child with its starter's environment is caught, and a list of names passes", () => {
  const caught = {
    "no env": `import { spawn } from "node:child_process";\nspawn("x", [], {});`,
    "no options": `import { execFile } from "node:child_process";\nexecFile("x", ["a"], () => {});`,
    "fork": `import { fork } from "node:child_process";\nfork("x.js", [], { stdio: "ignore" });`,
    "env: process.env": `import { spawn } from "node:child_process";\nspawn("x", [], { env: process.env });`,
    "env shorthand, process.env": `import { spawn } from "node:child_process";\nconst env = process.env;\nspawn("x", [], { env });`,
    "env: a spread of process.env": `import { spawn } from "node:child_process";\nspawn("x", [], { env: { ...process.env } });`,
    "env: withoutSecrets(process.env)": `import { spawn } from "node:child_process";\nspawn("x", [], { env: withoutSecrets(process.env) });`,
    "env: undefined": `import { spawn } from "node:child_process";\nspawn("x", [], { env: undefined });`,
    "env: a parameter": `import { spawn } from "node:child_process";\nexport const go = (env) => spawn("x", [], { env });`,
    "env in a spread only": [`import * as cp from "child_process";\ncp.execFileSync("x", [], { ...(t ? { env: {} } : {}) });`, /a spread in its options that may hold env/],
    "env, a computed name": `import { spawn } from "node:child_process";\nspawn("x", [], { ["env"]: process.env });`,
    "options in a variable": `import { spawn } from "node:child_process";\nexport const go = (o) => spawn("x", [], o);`,
    "arguments in a spread": [`import { spawn } from "node:child_process";\nspawn(...args);`, /its arguments in a spread/],
    "passed on": `import { spawn as s } from "node:child_process";\nexport const go = run(s);`,
    "dynamic import": `const { spawn } = await import("node:child_process");\nspawn("x", [], {});`,
    "require": `const { spawn } = require("node:child_process");\nspawn("x", [], {});`,
    "createRequire": `import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\nr("child_process").execFileSync("x");`,
    "a code string": "const RUNNER = `const { spawn } = require('node:child_process'); spawn('sh');`;",
    "process.binding": `process.binding("spawn_sync").spawn({ file: "x" });`,
    "default import, alias": `import cp from "node:child_process";\nconst run = cp.spawn;\nrun("x", [], {});`,
    "destructured from the namespace": `import * as cp from "node:child_process";\nconst { spawn } = cp;\nspawn("x", [], {});`,
    "promisified": `import { execFile } from "node:child_process";\nimport { promisify } from "node:util";\nconst p = promisify(execFile);\nawait p("x", []);`,
    "re-exported": `export { spawn } from "node:child_process";`,
    "a builder's name on a function of its own": `import { spawn } from "node:child_process";\nconst helperEnv = () => ({ ...process.env });\nspawn("x", [], { env: helperEnv() });`,
    "a builder's name imported from elsewhere": `import { spawn } from "node:child_process";\nimport { helperEnv } from "./mine.js";\nspawn("x", [], { env: helperEnv() });`,
    "a spread in its options that holds env": [`import { spawn } from "node:child_process";\nspawn("x", [], { stdio: "ignore", ...(t ? { env: process.env } : {}) });`, /a spread in its options that may hold env/],
    "a wrapper of process.env": [`import { watchedEnv } from "@parcha/agentrun-kernel/host";\nimport { spawn } from "node:child_process";\nspawn("x", [], { env: watchedEnv(process.env, "shim") });`, /env process\.env/],
    "a wrapper's name on a function of its own": `import { spawn } from "node:child_process";\nconst watchedEnv = (e) => process.env;\nspawn("x", [], { env: watchedEnv({ A: "1" }) });`,
    "env: a class field set from process.env": `import { spawn } from "node:child_process";\nclass A { #env = process.env; go() { spawn("x", [], { env: this.#env }); } }`,
  };
  // A case with a pattern is caught for its own reason: a lint that lost that check must not pass it on another.
  for (const [label, item] of Object.entries(caught)) {
    const [text, reason] = Array.isArray(item) ? item : [item];
    const found = probe(text);
    assert.notDeepEqual(found, [], `the lint misses a start with ${label}`);
    if (reason) assert.ok(found.some((why) => reason.test(why)), `the lint catches a start with ${label} for another reason, not its own: ${found.join("; ")}`);
  }
  const passes = {
    "a builder": `import { helperEnv } from "./helper-env.js";\nimport { execFile } from "node:child_process";\nexecFile("x", ["a"], { env: helperEnv() }, () => {});`,
    "a wrapper of a builder": `import { watchedEnv } from "@parcha/agentrun-kernel/host";\nimport { helperEnv } from "./helper-env.js";\nimport { spawn } from "node:child_process";\nspawn("x", [], { env: watchedEnv(helperEnv(), how) });`,
    "a trusted builder imported under another name": `import { helperEnv as picked } from "./helper-env.js";\nimport { spawn } from "node:child_process";\nspawn("x", [], { env: picked() });`,
    "a quoted env name written directly": `import { spawn } from "node:child_process";\nspawn("x", [], { "env": { PATH: "/bin" } });`,
    "written names": `import { spawn } from "node:child_process";\nspawn("x", [], { env: { PATH: process.env.PATH, LC_ALL: "C" } });`,
    "a const of written names, shorthand": `import { helperEnv } from "./helper-env.js";\nimport { spawn } from "node:child_process";\nconst env = { PATH: "/usr/bin", ...helperEnv() };\nspawn("x", [], { env });`,
    "a promisified start with a builder": `import { helperEnv } from "./helper-env.js";\nimport { execFile } from "node:child_process";\nimport { promisify } from "node:util";\nconst run = promisify(execFile);\nawait run("x", [], { env: helperEnv() });`,
    "a shell string with written names": `import { exec } from "node:child_process";\nexec("x", { env: { PATH: "/bin" } });`,
    "a spread in its options with no env": `import { helperEnv } from "./helper-env.js";\nimport { execFile } from "node:child_process";\nexecFile("x", [], { env: helperEnv(), ...(signal ? { signal } : {}) }, () => {});`,
    "a class field set by a builder": `import { dockerEnv } from "@parcha/agentrun-computer";\nimport { spawn } from "node:child_process";\nclass A { #env; constructor(e) { this.#env = dockerEnv(e); } go() { spawn("x", [], { env: this.#env }); } }`,
    "the nearest env of its scope": `import { helperEnv } from "./helper-env.js";\nimport { spawn } from "node:child_process";\nfunction a(env) { return env; }\nfunction b() { const env = helperEnv(); spawn("x", [], { env }); }`,
  };
  for (const [label, text] of Object.entries(passes)) assert.deepEqual(probe(text), [], `the lint refuses ${label}`);
});

const childStart = `import { spawn } from "node:child_process";\n`;
for (const [label, text] of Object.entries({
  "a quoted env name in an options spread": `spawn("x", [], { env: {}, ...{ "env": process.env } });`,
  "a reassigned env variable": `let env = {}; env = process.env; spawn("x", [], { env });`,
  "a reassigned options variable": `let opts = { env: {} }; opts = { env: process.env }; spawn("x", [], opts);`,
  "an import renamed to a trusted builder": `import { pickEnv as helperEnv } from "./helper-env.js"; spawn("x", [], { env: helperEnv(process.env, Object.keys(process.env)) });`,
  "an unrelated method sharing a builder's name": `import { helperEnv } from "./helper-env.js"; const other = { helperEnv: () => process.env }; spawn("x", [], { env: other.helperEnv() });`,
})) {
  test(`the child start lint refuses ${label}`, () => assert.notDeepEqual(probe(childStart + text), []));
}
