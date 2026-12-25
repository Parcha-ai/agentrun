// A Codex pane's sub-agents go no deeper than the run's max_depth, held by the session's model proxy (codex-attach.ts
// subagentDepthGuard), not by Codex: a V2 model's spawns ignore Codex's own max_depth. The pinned Codex runs through the
// pane's own config and proxy policy (codexPaneSetup), its provider a recording stand-in where every thread's first
// request spawns a helper, the tool offered or not (the proxy hides it from a sub-agent, and Codex runs the call anyway).
// A V2 model (gpt-6.1-sol) at max_depth 1: the child runs, the grandchild's first request is refused, never sent, and the
// child goes at the run's effort whatever its spawn asked. A V1 model with Codex's own max_depth raised past the setting:
// at 2 the grandchild runs too.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { startModelProxy } from "@parcha/agentrun-kernel/host";
import { codexPolicy } from "@parcha/agentrun-harness-codex";
import { endsWith } from "./fixtures/endings.mjs";

const codexAttachModule = await import("../dist/runner/codex-attach.js");
const { attachPolicy, codexPaneSetup, runnerCodex, startCodexAttach, SUBAGENT_DEPTH_REFUSED } = codexAttachModule;

const KEY = "session-key-not-a-secret";

const sse = (item) => [{ type: "response.created", response: { id: "r" } }, { type: "response.output_item.done", output_index: 0, item },
  { type: "response.completed", response: { id: "r", object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } }]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** Codex run once on `model` through the pane's proxy at `maxDepth` and effort low: the
 *  efforts of the threads whose first request reached the provider (a V2 spawn asks for xhigh), and the refusals the proxy answered. `codexDepth`:
 *  Codex's own max_depth, else the pane's config's. */
async function chain(t, binary, { model, maxDepth, namespace, codexDepth, argv = ["exec", "--skip-git-repo-check", "Use a helper to say hi."], repo = false }) {
  const MODEL = model;
  const home = mkdtempSync(join(tmpdir(), "codex-depth-"));
  endsWith(t, () => rmSync(home, { recursive: true, force: true }));
  const setup = codexPaneSetup({ model: { model: MODEL }, effort: "low", subagents: { enabled: true, maxDepth, maxThreads: 6 } }, codexPolicy);
  const refused = [];
  const seen = [];
  const make = (tools) => {
    const policy = setup.policy(tools);
    return { ...policy, apply: (...args) => {
      const one = (name) => { const value = args[2]?.headers?.[name]; return typeof value === "string" ? value : undefined; };
      if (args[2]?.host === undefined) seen.push({ thread: one("thread-id"), parent: one("x-codex-parent-thread-id"), kind: one("x-openai-subagent"), session: one("session-id") });
      try { return policy.apply(...args); } catch (error) { refused.push(error.message); throw error; }
    } };
  };
  const started = [];
  const proxy = await startModelProxy({
    policy: attachPolicy(make), model: MODEL, origin: "https://provider.invalid", credential: () => "provider-key", price: () => null, log: () => {},
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const answered = body.input.some((item) => item.type === "function_call_output");
      // Every thread's first request spawns, offered the tool or not: the proxy hides it from a sub-agent's request, and
      // Codex runs the call anyway (as a V2 model's script calls it), so the depth must hold without it.
      if (!answered) {
        started.push(body.reasoning?.effort);
        const n = started.length;
        return new Response(sse({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "spawn_agent", namespace, arguments: JSON.stringify(namespace === "collaboration" ? { task_name: `helper_${n}`, message: "Say hi, with a helper if you can.", fork_turns: "none", reasoning_effort: "xhigh" } : { message: "Say hi, with a helper if you can." }) }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      // A parent's answer waits, so the helpers it spawned run before `codex exec` ends with its root's turn.
      if (answered) await new Promise((resolve) => setTimeout(resolve, 6000));
      return new Response(sse({ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "done" }] }), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  }, KEY);
  endsWith(t, () => proxy.close());
  const config = setup.config(proxy.url, "AGENTRUN_SESSION_MODEL_KEY").replace(/^max_depth = \d+$/m, (line) => (codexDepth === undefined ? line : `max_depth = ${codexDepth}`));
  assert.match(config, /max_concurrent_threads_per_session = 6/);
  writeFileSync(join(home, "config.toml"), config);
  mkdirSync(join(home, "ws"));
  if (repo) {
    // A repository with one uncommitted change, for a review to read.
    const git = (...args) => spawnSync("git", ["-C", join(home, "ws"), ...args], { env: { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
    git("init", "-q");
    writeFileSync(join(home, "ws", "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "one");
    writeFileSync(join(home, "ws", "a.txt"), "two\n");
  }
  const child = spawn(binary, [...argv.slice(0, 1), ...(argv[0] === "exec" ? ["-C", join(home, "ws")] : []), ...argv.slice(1)], { cwd: join(home, "ws"), env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, AGENTRUN_SESSION_MODEL_KEY: KEY }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
  await once(child, "exit");
  clearTimeout(timer);
  return { started, refused, out, seen };
}

test("the pane's proxy holds a Codex pane's sub-agents to the run's max_depth and effort: V2 at 1, a child runs at the run's effort and a grandchild's first request is refused; at 2 the grandchild runs", { timeout: 400_000, skip: process.platform !== "linux" && "the pinned Codex is fetched for linux here" }, async (t) => {
  const cache = process.env.AGENTRUN_CODEX_CACHE ?? join(tmpdir(), "agentrun-test-codex");
  mkdirSync(cache, { recursive: true });
  const binary = await runnerCodex(cache);

  // V2: its collaboration tools are direct calls; Codex's own max_depth (1, the pane's config's) holds nothing for it.
  const one = await chain(t, binary, { model: "gpt-6.1-sol", maxDepth: 1, namespace: "collaboration" });
  assert.deepEqual(one.started, ["low", "low"], `the root and its child reached the provider, the child at the run's effort, not its spawn's xhigh; the grandchild never: ${one.out.slice(-2000)}`);
  assert.ok(one.refused.length >= 1 && one.refused.every((words) => words.startsWith(`${SUBAGENT_DEPTH_REFUSED}: this sub-agent is at depth 2`)), JSON.stringify(one.refused));

  // V1 (plain multi_agent_v1 calls), Codex's own max_depth raised past the setting's, as a V2 model behaves.
  const two = await chain(t, binary, { model: "gpt-reserve", maxDepth: 2, namespace: "multi_agent_v1", codexDepth: 3 });
  assert.equal(two.started.length, 3, `the grandchild ran too, its own child refused: ${two.out.slice(-2000)}`);
  assert.ok(two.refused.length >= 1 && two.refused.every((words) => words.startsWith(`${SUBAGENT_DEPTH_REFUSED}: this sub-agent is at depth 3`)), JSON.stringify(two.refused));
});

test("the depth guard keeps each thread's depth from its first request and fails closed on a sub-agent it can't place", () => {
  const { subagentDepthGuard } = codexAttachModule;
  const guard = subagentDepthGuard(1);
  const as = (thread, parent) => ({ headers: { "thread-id": thread, ...(parent ? { "x-codex-parent-thread-id": parent, "x-openai-subagent": "collab_spawn" } : {}) } });
  const refusal = (context) => { try { guard.admit(context); return undefined; } catch (error) { return [error.status, error.message]; } };
  assert.equal(refusal(as("root")), undefined, "a thread no sub-agent header names is a root, depth 0");
  assert.equal(refusal(as("other-root")), undefined, "a second root (a new thread in the TUI) too");
  assert.equal(refusal(as("child", "root")), undefined, "depth 1");
  assert.deepEqual(guard.admit(as("child")), { depth: 1, root: "root" }, "a child's root is its parent's");
  assert.equal(refusal(as("child")), undefined, "the child's later request, known by its thread (a compaction says no parent)");
  assert.deepEqual(refusal(as("grandchild", "child")), [403, `${SUBAGENT_DEPTH_REFUSED}: this sub-agent is at depth 2, and this run's sub-agents go 1 deep at most`]);
  assert.ok(refusal(as("grandchild")), "and every later request of that thread");
  assert.match(refusal(as("stray", "never-seen"))?.[1] ?? "", /parent thread is not one this session started/, "a parent this session never saw: refused");
  assert.ok(refusal({ headers: { "x-openai-subagent": "collab_spawn" } }), "a sub-agent that names no thread: refused");
  assert.ok(refusal({ headers: { "thread-id": "x", "x-openai-subagent": "review" } }), "a review that names no parent: refused");
});

test("a review whose parent the session never saw (a fresh pane's first action, the first after a runner restart, or a forged header) gets one slot at max_depth: it runs, its children are refused, and its root speaks later as a root", () => {
  const { subagentDepthGuard } = codexAttachModule;
  const as = (thread, parent, kind = "collab_spawn") => ({ headers: { "thread-id": thread, ...(parent ? { "x-codex-parent-thread-id": parent, "x-openai-subagent": kind } : {}) } });
  const refusal = (guard, context) => { try { guard.admit(context); return undefined; } catch (error) { return [error.status, error.message]; } };
  const fresh = subagentDepthGuard(1);
  assert.deepEqual(fresh.admit(as("review", "root", "review")), { depth: 1 }, "a fresh pane's /review: placed at max_depth");
  assert.deepEqual(fresh.admit(as("review", "root", "review")), { depth: 1 }, "and its later requests too");
  assert.deepEqual(refusal(fresh, as("helper", "review")), [403, `${SUBAGENT_DEPTH_REFUSED}: this sub-agent is at depth 2, and this run's sub-agents go 1 deep at most`], "a child the review spawns: refused");
  assert.deepEqual(fresh.admit(as("root")), { depth: 0, root: "root" }, "the root, when it speaks, is a root");
  assert.deepEqual(fresh.admit(as("child", "root")), { depth: 1, root: "root" }, "and its own child runs");

  // A runner restart: a new guard, the Codex session's threads all from before it.
  const restarted = subagentDepthGuard(1);
  assert.deepEqual(restarted.admit(as("review-2", "old-root", "review")), { depth: 1 }, "/review first after a restart runs");
  assert.match(refusal(restarted, as("old-child", "old-root"))?.[1] ?? "", /parent thread is not one this session started/, "a resumed child whose root has not spoken: refused, as before");
  assert.match(refusal(restarted, as("stray", "never-seen", "thread_spawn"))?.[1] ?? "", /parent thread is not one this session started/, "any other kind with an unknown parent: refused");

  // A forged review header buys the one capped slot and nothing under it.
  const forged = subagentDepthGuard(2);
  assert.deepEqual(forged.admit(as("forged", "nobody", "review")), { depth: 2 });
  assert.ok(refusal(forged, as("forged-child", "forged")), "its child: refused at depth 3");
});

test("a sub-agent's request goes at the run's effort, its spawn's reasoning_effort override never sent; the root's is as it sent it", () => {
  const route = { method: "POST", path: "/v1/responses" };
  const body = (effort) => ({ model: "gpt-6.1-sol", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], stream: true, reasoning: { effort, summary: "auto" } });
  const root = { headers: { "thread-id": "root" } };
  const child = { headers: { "thread-id": "child", "x-codex-parent-thread-id": "root", "x-openai-subagent": "collab_spawn" } };
  const sent = (policy, effort, context) => policy.apply(body(effort), route, context).reasoning;
  const run = attachPolicy(codexPaneSetup({ model: { model: "gpt-6.1-sol" }, effort: "low", subagents: { enabled: true, maxDepth: 1, maxThreads: 4 } }, codexPolicy).policy);
  assert.deepEqual(sent(run, "xhigh", root), { effort: "xhigh", summary: "auto" }, "the root's effort is the person's to pick in the TUI");
  assert.deepEqual(sent(run, "xhigh", child), { effort: "low", summary: "auto" }, "a child's override is the run's effort");
  // A run with no effort of its own: a child goes at the root thread's, as the root last sent it.
  const none = attachPolicy(codexPaneSetup({ model: { model: "gpt-6.1-sol" }, subagents: { enabled: true, maxDepth: 1, maxThreads: 4 } }, codexPolicy).policy);
  assert.deepEqual(sent(none, "medium", root), { effort: "medium", summary: "auto" });
  assert.deepEqual(sent(none, "xhigh", child), { effort: "medium", summary: "auto" });
  // Two roots at two efforts: each child goes at its own root's, whichever root spoke last.
  assert.deepEqual(sent(none, "high", { headers: { "thread-id": "root-2" } }), { effort: "high", summary: "auto" });
  assert.deepEqual(sent(none, "xhigh", child), { effort: "medium", summary: "auto" }, "the first root's child keeps the first root's");
  assert.deepEqual(sent(none, "low", { headers: { "thread-id": "child-2", "x-codex-parent-thread-id": "root-2", "x-openai-subagent": "collab_spawn" } }), { effort: "high", summary: "auto" });
});

test("a review with no run effort and no root effort keeps its own; with either known it goes at that one; any other child is unchanged", () => {
  const route = { method: "POST", path: "/v1/responses" };
  const body = (effort) => ({ model: "gpt-6.1-sol", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], stream: true, reasoning: { effort, summary: "auto" } });
  const review = { headers: { "thread-id": "review", "x-codex-parent-thread-id": "root", "x-openai-subagent": "review" } };
  const sent = (policy, effort, context) => policy.apply(body(effort), route, context).reasoning;
  const setup = (effort) => attachPolicy(codexPaneSetup({ model: { model: "gpt-6.1-sol" }, ...(effort ? { effort } : {}), subagents: { enabled: true, maxDepth: 1, maxThreads: 4 } }, codexPolicy).policy);
  assert.deepEqual(sent(setup(), "high", review), { effort: "high", summary: "auto" }, "a fresh pane's first /review, no run effort: its own effort reaches the provider");
  assert.deepEqual(sent(setup("low"), "high", review), { effort: "low", summary: "auto" }, "a run effort under the review's: the run's");
  const rooted = setup();
  sent(rooted, "medium", { headers: { "thread-id": "root" } });
  assert.deepEqual(sent(rooted, "high", review), { effort: "medium", summary: "auto" }, "a root effort under the review's: the root's");
  const none = setup();
  sent(none, undefined, { headers: { "thread-id": "root" } });
  assert.deepEqual(sent(none, "xhigh", { headers: { "thread-id": "child", "x-codex-parent-thread-id": "root", "x-openai-subagent": "collab_spawn" } }), { summary: "auto" }, "a spawned child with no effort known: its override dropped, as before");
});

test("a review as a fresh pane's first action runs: its parent, the root, has sent nothing yet, and the review is placed at max_depth, not refused", { timeout: 400_000, skip: process.platform !== "linux" && "the pinned Codex is fetched for linux here" }, async (t) => {
  const cache = process.env.AGENTRUN_CODEX_CACHE ?? join(tmpdir(), "agentrun-test-codex");
  mkdirSync(cache, { recursive: true });
  const binary = await runnerCodex(cache);
  const review = await chain(t, binary, { model: "gpt-6.1-sol", maxDepth: 1, namespace: "collaboration", argv: ["exec", "review", "--uncommitted"], repo: true });
  const [first] = review.seen;
  assert.equal(first?.kind, "review", JSON.stringify(review.seen));
  assert.ok(first.parent && !review.seen.some((one) => one.thread === first.parent), `its parent thread never sent a request: ${JSON.stringify(review.seen)}`);
  assert.deepEqual(review.refused, [], review.out.slice(-2000));
  assert.equal(review.started.length, 1, "the review's turn reached the provider");
  // Codex itself offers a review no collaboration tools and refuses its spawn; the proxy's cap is under it (the unit rows).
  assert.match(review.out, /unsupported call: collaboration\.?spawn_agent/);
});

const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const FAKE_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));

/** The `[agents]` table of the config.toml a Codex attach started with `subagents` (none: the option left out) writes
 *  to its pane's home, read as Codex reads it. The attach runs the stand-in app-server under the stand-in jail. */
async function writtenAgents(t, subagents) {
  const root = mkdtempSync(join(tmpdir(), "codex-attach-agents-"));
  endsWith(t, () => rmSync(root, { recursive: true, force: true }));
  const session = await startCodexAttach({
    runId: "run-agents",
    home: join(root, "home"),
    dir: join(root, "private"),
    path: process.env.PATH,
    claim: { signal: new AbortController().signal, underClaim: (operation) => operation() },
    binary: APP_SERVER,
    boxBinary: "/fake/codex",
    jail: FAKE_JAIL,
    makeBox: async () => { throw new Error("no sandbox needed"); },
    model: { model: "gpt-6.1-sol", origin: "https://example.com", credential: () => "unused", fetch: async () => new Response(null, { status: 503 }) },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    hand: { put: async () => true, drop: async () => {} },
    ...(subagents ? { subagents } : {}),
  });
  endsWith(t, () => session.stop());
  // smol-toml makes its tables without a prototype: spread into a plain object, every key kept, to compare strictly.
  return { ...parseToml(readFileSync(join(root, "home", "config.toml"), "utf8")).agents };
}

test("a Codex attach writes the session's sub-agents setting into its pane's config.toml: on, with its depth and thread cap; off or unset, none", { timeout: 60_000 }, async (t) => {
  assert.deepEqual(await writtenAgents(t, { enabled: true, maxDepth: 2, maxThreads: 5 }), { enabled: true, max_depth: 2, max_concurrent_threads_per_session: 5 });
  assert.deepEqual(await writtenAgents(t, { enabled: false, maxDepth: 2, maxThreads: 5 }), { enabled: false, max_depth: 0 });
  assert.deepEqual(await writtenAgents(t, undefined), { enabled: false, max_depth: 0 });
});
