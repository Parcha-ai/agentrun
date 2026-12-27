// The image ships no coding-agent CLI: docker/image-check.sh refuses a tree that holds the Claude Agent SDK (or a platform
// package of it), the Claude CLI, or the Codex CLI (its launcher, a platform package of it, or its bin link), at the top or
// nested. Each installs itself on first use into the data's harnesses (harness-install.ts), never from the image. The
// Dockerfile leaves them out of the dependencies the image takes and runs the check on the final image's tree.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = fileURLToPath(new URL("../docker/image-check.sh", import.meta.url));
const DOCKERFILE = new URL("../docker/Dockerfile", import.meta.url);

const check = (root, extra = {}) => spawnSync("sh", [CHECK, root], { cwd: dirname(root), env: { ...env, ...extra }, encoding: "utf8" });

const tree = async (t, files, links = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "agentrun-image-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "opt");
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), "{}");
  }
  for (const [link, target] of Object.entries(links)) {
    await mkdir(dirname(join(root, link)), { recursive: true });
    await symlink(target, join(root, link));
  }
  return root;
};

// The packages an image legitimately carries, next to the names the check refuses: the Codex adapter is the server's own
// dependency, its CLI is not.
const kept = ["node_modules/@anthropic-ai/sdk/package.json", "node_modules/@openai/other/package.json", "node_modules/@parcha/agentrun-serve/package.json", "node_modules/@parcha/agentrun-harness-codex/package.json", "node_modules/.bin/agentrun-serve", "packages/serve/scripts/dial-conformance.mjs"];

test("the image check refuses a tree without serve's scripts/dial-conformance.mjs, which a dial provider's conformance run starts", async (t) => {
  const root = await tree(t, kept.filter((file) => !file.endsWith("dial-conformance.mjs")));
  const result = check(root);
  assert.equal(result.status, 1, `exit ${result.status}: ${result.stdout}`);
  assert.equal(result.stderr, `image check: ${root} has no packages/serve/scripts/dial-conformance.mjs, which a dial provider's conformance run starts\n`);
});

test("the image keeps serve's scripts: the context's allowlist takes packages/ whole, the build stage copies it whole, the layout lays the scripts the image runs beside serve's archive, and the final stage copies the layout's packages", async () => {
  const ignore = (await readFile(new URL("../../../.dockerignore", import.meta.url), "utf8")).split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
  assert.ok(ignore.includes("!packages/"), "the allowlist takes packages/");
  // The test files of the packages' test folders and of the scripts are left out (a change to tests alone keeps the
  // image's build cached), and no script the image runs is one; docker-context.test.mjs copies a context through BuildKit
  // and finds serve's scripts in it.
  const testFiles = ["packages/*/test/**/*.test.mjs", "scripts/**/*.test.mjs"];
  for (const line of ignore.filter((one) => !one.startsWith("!") && !testFiles.includes(one))) assert.equal(/scripts|\.mjs/.test(line), false, `.dockerignore leaves out no script: ${line}`);
  const stages = (await readFile(DOCKERFILE, "utf8")).split(/^FROM /m).slice(1);
  assert.match(stages.find((stage) => /^\S+ AS build\n/.test(stage)) ?? "", /^COPY packages packages$/m, "the build stage copies packages/ whole");
  // serve's archive holds no scripts/: the layout copies the three the image runs (the dial conformance run, the harness
  // bake a derived image repeats, and the runner's bundle, which the layout runs itself) from the context, after serve is laid.
  const layout = stages.find((stage) => /^\S+ AS layout\n/.test(stage)) ?? "";
  assert.match(layout, /^COPY packages\/serve\/scripts\/dial-conformance\.mjs packages\/serve\/scripts\/bake-harnesses\.mjs packages\/serve\/scripts\/bundle-runner\.mjs packages\/serve\/scripts\/compile-runner\.mjs packages\/serve\/scripts\/$/m, "the layout copies serve's dial-conformance.mjs, bake-harnesses.mjs, bundle-runner.mjs and compile-runner.mjs");
  assert.ok(layout.indexOf("COPY packages/serve/scripts/") > layout.indexOf("lay-packages.mjs /tmp/packed /src"), "after the packages are laid, which empties each package's folder");
  assert.match(stages.at(-1) ?? "", /^COPY --from=layout --chown=root:root \/src\/packages \/opt\/agentrun\/packages$/m, "the final stage copies the layout's packages to /opt/agentrun");
});

test("a tree with none of the held-back CLIs passes the image check", async (t) => {
  const result = check(await tree(t, kept));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no Claude Agent SDK, Claude CLI or Codex CLI/);
});

// Each case: what the tree holds beside the kept packages, and the path the check names (where it prunes).
for (const [what, file, named] of [
  ["the Claude Agent SDK", "node_modules/@anthropic-ai/claude-agent-sdk/package.json", "node_modules/@anthropic-ai/claude-agent-sdk"],
  ["a platform package of the SDK, which holds the Claude CLI", "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json", "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"],
  ["the Claude CLI package", "node_modules/@anthropic-ai/claude-code/package.json", "node_modules/@anthropic-ai/claude-code"],
  ["a copy nested under a workspace package", "packages/run-adapters-claude-agent/node_modules/@anthropic-ai/claude-agent-sdk/package.json", "packages/run-adapters-claude-agent/node_modules/@anthropic-ai/claude-agent-sdk"],
  ["the Codex CLI's launcher", "node_modules/@openai/codex/package.json", "node_modules/@openai/codex"],
  ["a platform package of Codex, which holds its binary", "node_modules/@openai/codex-linux-x64/package.json", "node_modules/@openai/codex-linux-x64"],
  ["a Codex nested under a workspace package", "packages/run-adapters-codex/node_modules/@openai/codex/package.json", "packages/run-adapters-codex/node_modules/@openai/codex"],
]) {
  test(`the image check refuses ${what}, and names it`, async (t) => {
    const root = await tree(t, [...kept, file]);
    const result = check(root);
    assert.equal(result.status, 1, `exit ${result.status}: ${result.stdout}`);
    assert.ok(result.stderr.split("\n").includes(join(root, named)), `stderr names ${named}: ${result.stderr}`);
  });
}

for (const [name, target] of [["claude", "../@anthropic-ai/claude-code/cli.js"], ["codex", "../@openai/codex/bin/codex.js"]]) {
  test(`the image check refuses a ${name} bin link left behind, even a dangling one`, async (t) => {
    const root = await tree(t, kept, { [`node_modules/.bin/${name}`]: target });
    const result = check(root);
    assert.equal(result.status, 1, `exit ${result.status}: ${result.stdout}`);
    assert.ok(result.stderr.split("\n").includes(join(root, `node_modules/.bin/${name}`)), `stderr names the link: ${result.stderr}`);
  });
}

test("the image check accepts a tree given as a path relative to its working directory", async (t) => {
  const root = await tree(t, kept);
  const result = spawnSync("sh", [CHECK, basename(root)], { cwd: dirname(root), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("the Dockerfile removes the CLIs from the dependencies the image takes, and from the build's after the build, and runs the check on the final image's tree", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const stages = dockerfile.split(/^FROM /m).slice(1);
  const final = stages.at(-1) ?? "";
  // The image's node_modules is the runtime-deps stage's. The build stage removes the same names once its build, which
  // type-checks against them, is done: the harness bake that follows runs beside the tree the image ships.
  for (const [what, name] of [["the runtime's dependencies", "runtime-deps"], ["the build stage", "build"]]) {
    const stage = stages.find((one) => one.startsWith(`deps AS ${name}\n`)) ?? "";
    for (const gone of ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk-*", "@anthropic-ai/claude-code", ".bin/claude", "@openai/codex", "@openai/codex-*", ".bin/codex"])
      assert.ok(stage.includes(` node_modules/${gone} `) || stage.includes(` node_modules/${gone} \\`) || stage.includes(` node_modules/${gone}\n`), `${what} remove node_modules/${gone}`);
  }
  const build = stages.find((stage) => stage.startsWith("deps AS build\n")) ?? "";
  assert.ok(build.indexOf("rm -rf node_modules/@anthropic-ai/claude-agent-sdk ") > build.indexOf("node scripts/build-workspaces.mjs"), "the build stage removes them after the workspace's build");
  assert.match(final, /^COPY --from=runtime-deps --chown=root:root \/src\/node_modules \/opt\/agentrun\/node_modules$/m, "the image's node_modules is the runtime's dependencies");
  assert.doesNotMatch(final, /^COPY --from=(?!runtime-deps )\S+ [^\n]*node_modules/m, "and no other stage's");
  // Under /opt/agentrun: the tree itself or a path in it, never a sibling such as /opt/agentrun-codex (the pane's baked
  // Codex, outside the tree the check reads).
  const copies = [...final.matchAll(/^COPY [^\n]* \/opt\/agentrun(?:\/\S*)?$/gm)].map((copy) => copy.index);
  const run = final.indexOf("RUN sh /opt/agentrun/packages/serve/docker/image-check.sh /opt/agentrun");
  assert.equal(copies.length, 3, "the final stage puts three things under /opt/agentrun: the runtime's node_modules, the layout's packages and the one repository script they import");
  assert.ok(run > Math.max(...copies), "the final stage runs the image check after everything under /opt/agentrun is in");
  assert.doesNotMatch(final, /^COPY [^\n]* \/opt\/agentrun\/\S*codex\S*$/m, "the pane's baked Codex goes beside the tree, not in it");
  assert.ok(run < final.indexOf("USER node"), "the check runs before the image drops to the node user");
});
