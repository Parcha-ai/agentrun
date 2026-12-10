// The scenarios, written once over a kind's driver (kinds/*.mjs). Each runs for one kind with `x`, the run's context:
// x.c (the API), x.o (flags), x.R (the report: check, skip, time, under, created), x.k (the kind), x.T (limits),
// x.S (what earlier scenarios of this kind left: agent, run), x.tag. A capability the kind lacks is a SKIP with why.
import { can } from "../kinds/index.mjs";
import { now, sleep, stats } from "./core.mjs";

export const LIMITS = { coldUp: 60_000, firstShell: 10_000, warmShell: 500, attachOpen: 2_000, firstFrame: 2_000, joinUp: 5_000, ttft: 15_000, turn: 30_000, tool: 1_500, webFetch: 8_000, abort: 3_000, stop: 15_000, clientClosed: 20_000, tuiFirstDraw: 30_000, tuiJoinDraw: 15_000, wake: 60_000, journalWait: 5_000 };

const WEB_CASES = [
  { id: "html", args: { url: "https://example.com" }, ok: true, expect: /Example Domain/i },
  { id: "large_offset", args: { url: "https://en.wikipedia.org/wiki/Python_(programming_language)", offset: 20000, max_chars: 1500 }, ok: true, expect: /next_offset|offset/i },
  { id: "pdf", args: { url: "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf" }, ok: true, expect: /Dummy PDF/i, severity: "warn" },
  { id: "404", args: { url: "https://httpbin.org/status/404" }, ok: false, expect: /404/ },
  { id: "redirect", args: { url: "https://httpbin.org/redirect-to?url=https%3A%2F%2Fexample.com%2F" }, ok: true, expect: /Example Domain/i },
  { id: "private_host", args: { url: "http://169.254.169.254/latest/meta-data/" }, ok: false, expect: /not a public host|refused|private/i },
];

/** Waits for the pane's attach to answer 101 (or the run to end), with the run's transitions as the server shows them. */
export async function waitUp(x, runId, limitMs = x.T.coldUp) {
  const t = now();
  const seen = [];
  let last = "";
  let ended = null;
  const poll = (async () => {
    while (now() - t < limitMs + 5_000 && !ended) {
      const j = (await x.c.api("GET", `/runs/${runId}`)).json ?? {};
      const key = `${j.status}/${j.state}/${j.claim ? "claimed" : "unclaimed"}/${j.computer?.state ?? "-"}`;
      if (key !== last) { seen.push({ ms: Math.round(now() - t), key }); last = key; }
      if (["failed", "cancelled", "completed"].includes(j.status)) { ended = j; return; }
      await sleep(400);
    }
  })();
  let status = 0;
  while (now() - t < limitMs && !ended) {
    status = await x.c.probe(runId, x.k.attach);
    if (status === 101) break;
    await sleep(250);
  }
  const upMs = Math.round(now() - t);
  ended = ended ?? true;
  await Promise.race([poll, sleep(500)]);
  return { upMs, status, transitions: seen };
}

const agentDef = (x, id, extra = {}) => ({ definition: { id, name: x.o.repo ?? id, instructions: "autoqa throwaway agent", harness: x.k.harness, computers: JSON.parse(x.o.computers), ...(x.o.repo ? { repo: x.o.repo } : {}), ...(x.k.model(x.o) ? { model: x.k.model(x.o) } : {}), ...extra } });

/** Makes an agent of this kind; its id, or undefined (checked). */
export async function makeAgent(x, sc, id, extra) {
  const a = await x.c.api("POST", "/agents", agentDef(x, id, extra));
  // A server without this kind's harness (an older base): the kind is a SKIP, not a failure.
  const words = a.json?.error?.message ?? "";
  if ((a.status === 409 || a.status === 422) && /harness/i.test(words) && /not offered|not_an_option|unknown/i.test(`${words} ${a.json?.error?.code ?? ""}`)) {
    x.S.unsupported = `the server refuses harness "${x.k.harness}": ${words}`;
    x.R.skip(sc, "harness_supported", x.S.unsupported, { kind: x.k.name });
    return undefined;
  }
  x.R.check(sc, "agent_created", a.status === 201, `POST /agents ${id} ${a.status} in ${a.ms} ms ${a.json?.error?.message ?? ""}`, { kind: x.k.name });
  if (a.status !== 201) return undefined;
  x.R.created("agent", id, `kind=${x.k.name}`);
  return { id, ms: a.ms };
}

/** Why the server won't run this pane, from its refusal of the start, or undefined. 422 on the field `pane`: not_an_option
 *  (an unknown CLI, a hold, or a computer that isn't a sandbox) or not_allowed (the pane flag is off); 409: not offered. */
export function paneRefusal(r) {
  const issue = (r.json?.error?.fields ?? []).find((f) => f.field === "pane");
  const words = r.json?.error?.message ?? "";
  if (r.status === 422 && issue) {
    const meaning = { not_an_option: "not an option here (an unknown CLI, a hold, or a computer that isn't a sandbox)", not_allowed: "not allowed (the pane flag is off)" }[issue.reason] ?? issue.reason;
    return `${meaning}: ${issue.message ?? words}`;
  }
  if (r.status === 409 && /not offered/i.test(words)) return `not offered: ${words}`;
  return undefined;
}

/** Starts the agent's pane; the run id and whether it joined a live one. */
export async function startPane(x, sc, agent, content = `autoqa ${x.k.name}`) {
  const r = await x.c.api("POST", `/agents/${agent}/runs`, { input: { content }, pane: x.k.pane, max_cost_usd: Number(x.o["max-cost-usd"]) });
  // A server that doesn't run this kind's panes (an older base, the flag off): every check of the kind is a SKIP.
  const why = paneRefusal(r);
  if (why) { x.S.unsupported = `the server refuses pane "${x.k.pane}": ${why}`; x.R.skip(sc, "pane_supported", x.S.unsupported, { kind: x.k.name }); return undefined; }
  x.R.check(sc, "pane_started", r.status === 201 || r.status === 202 || r.status === 200, `POST runs ${r.status} in ${r.ms} ms ${r.json?.error?.message ?? ""}`, { kind: x.k.name });
  if (!r.json?.run_id) return undefined;
  if (!r.json.existing) x.R.created("run", r.json.run_id, `agent=${agent} kind=${x.k.name}`);
  return { runId: r.json.run_id, existing: r.json.existing === true, ms: r.ms };
}

const token = (x, what) => `${what}-${x.k.name}-${Math.random().toString(36).slice(2, 7)}`;
const flat = (n) => String(n ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** Whether a tool's name, as a CLI shows or lists it, is `tool`: mcp__agentrun__web_fetch, mcp_agentrun_web_fetch and
 *  McpAgentrunWebFetch are one name, and each holds web_fetch. */
const isTool = (name, tool) => flat(name).includes(flat(tool));
const toolCall = (x, op, args, then = "done") => `Call the tool ${x.k.tools[op]} once with exactly these arguments: ${JSON.stringify(args)}. Then reply with just: ${then}`;

/** The run's timeline, every page (`after` its `next_after` while `has_more`), a row changed in place kept once.
 *  `whole`: calls=whole, each tool_result row with its output (`tool_result_text`). */
async function timeline(x, runId, { whole = false } = {}) {
  const rows = new Map();
  let after;
  for (let page = 0; page < 50; page++) {
    const q = [whole ? "calls=whole" : "", after !== undefined ? `after=${after}` : ""].filter(Boolean).join("&");
    const got = (await x.c.api("GET", `/runs/${runId}/timeline${q ? `?${q}` : ""}`)).json;
    for (const r of got?.rows ?? []) rows.set(r.id ?? `seq-${r.seq}`, r);
    if (!got?.has_more || got.next_after === undefined || got.next_after === after) break;
    after = got.next_after;
  }
  return [...rows.values()];
}

/** Timeline rows of the run's journaled tool calls (the pane MCP's), with their server-side ms where the row has one. */
async function toolRows(x, runId, match) {
  return (await timeline(x, runId)).filter((r) => r.kind === "tool_use" && match.test(r.tool_name ?? "")).map((r) => ({ id: r.tool_use_id, name: r.tool_name, ms: r.duration_ms ?? r.ms ?? (r.ended_at && r.started_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : null), status: r.tool_status ?? r.status }));
}

/** The journaled calls matching `match`, each with its result as the server recorded it: `status` (success, failed),
 *  `refused`, and `text` (the output whole, else its preview); `done` once its tool_result row is there. */
export async function toolResults(x, runId, match) {
  const rows = await timeline(x, runId, { whole: true });
  const results = new Map(rows.filter((r) => r.kind === "tool_result" && r.tool_use_id).map((r) => [r.tool_use_id, r]));
  return rows.filter((r) => r.kind === "tool_use" && match.test(r.tool_name ?? "")).map((u) => {
    const res = results.get(u.tool_use_id);
    return { id: u.tool_use_id, name: u.tool_name, done: !!res, status: res?.tool_status ?? null, refused: res?.refused === true, text: res?.tool_result_text ?? res?.tool_result_preview ?? null };
  });
}

/** The first call journaled after the first `from` that has its result, waited for up to `ms`. */
async function nextResult(x, runId, match, from, ms) {
  for (const end = now() + ms; ;) {
    const got = (await toolResults(x, runId, match)).slice(from).find((y) => y.done);
    if (got || now() >= end) return got;
    await sleep(500);
  }
}

/** The MCP server name this harness run saves under: --mcp-name and the run's tag, as the server spells a name
 *  (lowercase letters, digits and dashes, a letter first, at most 32), so two runs never share one. */
export function mcpName(prefix, tag) {
  const flat = `${prefix || "qamcp"}-${tag}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "");
  return (flat || "qamcp").slice(0, 32).replace(/-+$/, "");
}

// ---------------------------------------------------------------- scenarios
export const SCENARIOS = {
  async start(x) {
    const sc = "start";
    const K = { kind: x.k.name };
    const agent = await makeAgent(x, sc, `${x.tag}-${x.k.name}`);
    if (!agent) return;
    x.S.agent = agent.id;
    const run = await startPane(x, sc, agent.id);
    if (!run) return;
    x.S.run = run.runId;
    const up = await waitUp(x, run.runId);
    x.R.time(`${x.k.name}_api_start_ms`, run.ms);
    x.R.under(sc, "cold_up", up.upMs, x.T.coldUp, `POST run to attach 101; transitions ${JSON.stringify(up.transitions)}`, K);
    if (up.status !== 101) return x.R.check(sc, "attach_answers", false, `attach status ${up.status}`, K);
    const s = await x.k.open(x.c, run.runId, { log: x.log });
    x.S.session = s;
    x.R.under(sc, "attach_open", s.openMs, x.T.attachOpen, "", K);
    x.R.under(sc, "first_frame", s.firstMs, x.T.firstFrame, x.k.name === "pi" ? "get_messages answered" : x.k.name === "codex" ? "initialize answered" : "the screen's first frame", K);
    if (x.k.screen) {
      const drawn = await s.waitFor((t) => x.k.screen.ready.test(t), 60_000);
      x.R.check(sc, "cli_drawn", !!drawn, drawn ? "the CLI's prompt is on the screen" : `no prompt marker in 60 s; screen tail ${JSON.stringify(s.text().slice(-300))}`, { ...K, severity: x.k.screen.calibrated ? "fail" : "warn" });
      x.R.time(`${x.k.name}_rtt_ms`, await s.ping());
      x.R.time(`${x.k.name}_echo_ms`, await s.echo());
      x.save?.(`${x.k.name}-wire-01-start`, s.text());
    }
    const conv = await s.conversation();
    x.R.check(sc, "conversation", !!conv?.id || x.k.name === "codex", JSON.stringify(conv), K);
    const shellCan = can(x.k, "userShell");
    if (shellCan !== true) return x.R.skip(sc, "first_shell", shellCan, K);
    const first = await s.shell("true");
    x.R.under(sc, "first_shell", first.ms, x.T.firstShell, "the sandbox got for the first command", K);
    const warm = [];
    for (let i = 0; i < x.reps; i++) warm.push((await s.shell("true")).ms);
    for (const w of warm) x.R.time(`${x.k.name}_warm_shell_ms`, w);
    x.R.under(sc, "warm_shell_p50", stats(warm)?.p50, x.k.screen ? x.T.turn : x.T.warmShell, JSON.stringify(stats(warm)), { ...K, metric: `${x.k.name}_warm_shell_p50` });
    const who = await s.shell("pwd; test -d /workspace/.git && git -C /workspace log --oneline -1 | cut -c1-7");
    x.R.check(sc, "in_sandbox_workspace", who.exitCode === 0 && /\/workspace/.test(who.output ?? ""), (who.output ?? "").slice(-200), K);
    const egress = await s.shell("curl -sS -m 8 -o /dev/null -w 'EX%{http_code}' https://example.com; echo; curl -sS -m 8 -o /dev/null -w 'GH%{http_code}' https://github.com; echo");
    const ex = /EX(\d{3})/.exec(egress.output ?? "")?.[1], gh = /GH(\d{3})/.exec(egress.output ?? "")?.[1];
    x.S.egressBlocksExample = ex === "000";
    x.R.check(sc, "sandbox_egress", gh !== undefined && gh !== "000", `example.com ${ex}, github.com ${gh}`, K);
  },

  async join(x) {
    const sc = "join";
    const K = { kind: x.k.name };
    if (!x.S.run) return x.R.skip(sc, "needs_start", "no pane", K);
    const ok = can(x.k, "join");
    if (ok !== true) return x.R.skip(sc, "join", ok, K);
    const mark = token(x, "join");
    const a = x.S.session;
    const before = await a.prompt(`Reply with exactly: ${mark}`, { expect: mark, timeoutMs: 120_000 });
    x.R.check(sc, "first_client_answer", new RegExp(mark).test(before.text) || before.firstTextMs !== null, `${before.end} ${JSON.stringify(before.text.slice(0, 80))}`, K);
    const t = now();
    const r = await x.c.api("POST", `/agents/${x.S.agent}/runs`, { input: { content: "autoqa join" }, pane: x.k.pane });
    x.R.check(sc, "join_existing", r.json?.run_id === x.S.run && r.json?.existing === true, `status ${r.status} existing=${r.json?.existing} same=${r.json?.run_id === x.S.run}`, K);
    const b = await x.k.open(x.c, x.S.run, { hello: { pty: "last" }, log: x.log });
    x.R.under(sc, "join_up", Math.round(now() - t), x.T.joinUp, `POST to the second client's first frame`, K);
    if (x.k.screen) {
      x.R.check(sc, "same_terminal", b.ready?.pty === a.ready?.pty && b.ready?.viewers >= 2, `a ${a.ready?.pty}, b ${JSON.stringify(b.ready)}`, K);
      x.R.check(sc, "snapshot_has_history", b.text().includes(mark), `the joiner's first frame holds the earlier answer: ${b.text().includes(mark)}`, K);
    } else if (x.k.name === "pi") {
      const ma = (await a.ask({ type: "get_messages" })).data?.messages?.length, mb = (await b.ask({ type: "get_messages" })).data?.messages?.length;
      x.R.check(sc, "same_conversation", ma === mb && ma > 0, `messages a ${ma}, b ${mb}`, K);
    } else if (x.k.name === "codex") {
      const ids = await b.conversations().catch((e) => [String(e.message)]);
      const mine = (await a.conversation()).id;
      x.R.check(sc, "sees_first_thread", ids.includes(mine), `thread ${mine} in the joiner's thread/list (${ids.length} threads; initialize ${b.initialized})`, K);
      const rs = await b.resume(mine).catch((e) => ({ ok: false, error: e.message }));
      x.R.check(sc, "resumes_first_thread", rs.ok, `thread/resume ${mine}: ${rs.ms ?? ""} ms ${rs.error ?? ""}`, K);
    }
    // A prompt from the joiner, seen by the first client.
    const mark2 = token(x, "joined");
    let seenByA = false;
    const watch = x.k.screen ? null : new Promise((resolve) => { const l = (ev) => { if (JSON.stringify(ev).includes(mark2)) { seenByA = true; a.listeners.delete(l); resolve(); } }; a.listeners.add(l); setTimeout(() => { a.listeners.delete(l); resolve(); }, 60_000); });
    const fromB = await b.prompt(`Reply with exactly: ${mark2}`, { expect: mark2, timeoutMs: 120_000 });
    if (x.k.screen) seenByA = !!(await a.waitFor((t) => t.includes(mark2), 10_000));
    else await Promise.race([watch, sleep(3000)]);
    x.R.check(sc, "fan_out", seenByA, `the joiner's turn (${fromB.end}) reached the first client: ${seenByA}`, K);
    b.close();
  },

  async reattach(x) {
    const sc = "reattach";
    const K = { kind: x.k.name };
    if (!x.S.run) return x.R.skip(sc, "needs_start", "no pane", K);
    const ok = can(x.k, "reattach");
    if (ok !== true) return x.R.skip(sc, "reattach", ok, K);
    const open = [], first = [];
    for (let i = 0; i < x.reps; i++) {
      const s = await x.k.open(x.c, x.S.run, { hello: { pty: "last" }, log: x.log });
      open.push(s.openMs); first.push(s.firstMs);
      x.R.time(`${x.k.name}_reattach_open_ms`, s.openMs); x.R.time(`${x.k.name}_reattach_first_ms`, s.firstMs);
      s.close();
      await sleep(300);
    }
    x.R.under(sc, "open_p50", stats(open)?.p50, x.T.attachOpen, JSON.stringify(stats(open)), { ...K, metric: `${x.k.name}_reattach_open_p50` });
    x.R.under(sc, "first_frame_p50", stats(first)?.p50, x.T.firstFrame, JSON.stringify(stats(first)), { ...K, metric: `${x.k.name}_reattach_first_p50` });
  },

  async prompt(x) {
    const sc = "prompt";
    const K = { kind: x.k.name };
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const sev = x.k.screen && !x.k.screen.calibrated ? "warn" : "fail";
    let good = 0;
    for (let i = 0; i < x.reps; i++) {
      const mark = token(x, "pong");
      const r = await x.S.session.prompt(`Reply with exactly: ${mark}`, { expect: mark, timeoutMs: 120_000 });
      if (r.text.includes(mark) || (x.k.screen && r.firstTextMs !== null)) good++;
      x.R.time(`${x.k.name}_ttft_ms`, r.ttftMs ?? r.firstTextMs);
      x.R.time(`${x.k.name}_turn_ms`, r.turnMs);
      if (r.errors.length) x.R.check(sc, `errors_${i}`, false, r.errors.join("; "), K);
    }
    x.R.check(sc, "answers", good === x.reps, `${good}/${x.reps} answers held their token`, { ...K, severity: sev });
    const tt = stats(x.R.report.timings[`${x.k.name}_ttft_ms`] ?? []);
    x.R.check(sc, "ttft_p50", (tt?.p50 ?? Infinity) <= x.T.ttft, `${JSON.stringify(tt)} (${x.k.screen ? "first answer line on the screen" : "first model delta"})`, { ...K, severity: sev });
    x.save?.(`${x.k.name}-wire-02-prompt`, x.S.session.text?.());
  },

  async tools(x) {
    const sc = "tools";
    const K = { kind: x.k.name };
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const sev = x.k.screen && !x.k.screen.calibrated ? "warn" : "fail";
    const s = x.S.session;
    const n = Math.min(x.reps, 3);
    const want = { write: /write|apply_patch/i, read: /read|bash|shell/i, edit: /edit|apply_patch/i, bash: /bash|shell|commandExecution/i };
    for (let i = 0; i < n; i++) {
      const f = `/workspace/autoqa-${x.k.name}-${i}.txt`;
      const mark = token(x, "file");
      const T = x.k.tools;
      const ops = [
        ["write", `Use the ${T.write} tool to create ${f} containing exactly the text: ${mark}\nThen reply with just: ok`],
        ["read", `Use the ${T.read} tool to read ${f}, then reply with its content and nothing else.`],
        ["edit", `Use the ${T.edit} tool on ${f} to replace "${mark}" with "${mark}-edited". Then reply with just: ok`],
        ["bash", `Use the ${T.bash} tool to run: cat ${f} and reply with its output only.`],
      ];
      for (const [op, text] of ops) {
        const r = await s.prompt(text, { timeoutMs: 120_000, ...(op === "read" ? { expect: mark } : op === "bash" ? { expect: `${mark}-edited` } : {}) });
        const call = r.tools.find((t) => want[op].test(t.name)) ?? r.tools[0];
        if (r.source === "events") x.S.toolsFromEvents = true;
        x.R.check(sc, `${op}_${i}`, !!call && !call.isError, call ? `${call.name} ${call.ms} ms (${r.source})` : `no tool call; turn ${r.end} ${r.errors.join("; ")} ${JSON.stringify(r.text.slice(0, 80))}`, { ...K, severity: sev });
        if (call?.ms !== null && call?.ms !== undefined) x.R.time(`${x.k.name}_tool_${op}_ms`, call.ms);
        x.R.time(`${x.k.name}_ttft_ms`, r.ttftMs ?? r.firstTextMs);
        x.R.time(`${x.k.name}_turn_ms`, r.turnMs);
        // An answer counts only when it holds the token: "file missing" is an answer too.
        if (i === 0 && op === "read") x.R.check(sc, "read_answer", r.text.includes(mark), `answer ${JSON.stringify(r.text.slice(0, 80))}`, { ...K, severity: sev });
        if (i === 0 && op === "bash") x.R.check(sc, "edit_landed", r.text.includes(`${mark}-edited`), `cat after edit: ${JSON.stringify(r.text.slice(0, 80))}`, { ...K, severity: sev });
      }
      // The edited file read apart from the model, by the person's shell: exactly the edited text, nothing else.
      if (i === 0) {
        const shellCan = can(x.k, "userShell");
        if (shellCan !== true) x.R.skip(sc, "edited_file_content", `${shellCan}: the file is read only through the model (edit_landed)`, K);
        else {
          const got = await s.shell(`cat ${f}`);
          const lines = String(got.output ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
          x.R.check(sc, "edited_file_content", lines.length === 1 && lines[0] === `${mark}-edited`, `cat ${f}: ${JSON.stringify(String(got.output ?? "").slice(0, 120))}`, { ...K, severity: sev });
        }
      }
    }
    for (const op of ["write", "read", "edit", "bash"]) {
      const st = stats(x.R.report.timings[`${x.k.name}_tool_${op}_ms`] ?? []);
      const fromScreen = x.k.screen && !x.S.toolsFromEvents;
      if (st) x.R.check(sc, `${op}_p50`, st.p50 <= x.T.tool, `${JSON.stringify(st)}${fromScreen ? " (from the screen: tool line to result line)" : x.k.screen ? " (the runner's own times, from the session's events)" : ""}`, { ...K, severity: fromScreen ? "warn" : "fail" });
    }
    // A kind whose sandbox calls the server journals (under their own names: sandbox.read, Bash, shell) is checked for
    // them; one whose calls are its CLI's own says why there are none.
    if (typeof x.k.journal === "string") x.R.skip(sc, "tools_journaled", x.k.journal, K);
    else if (x.k.journal && x.S.run) {
      const rows = await toolRows(x, x.S.run, /^(?:sandbox\.(?:read|write|edit|bash)|Bash|shell)$/);
      x.R.check(sc, "tools_journaled", rows.length > 0, `${rows.length} sandbox call rows in the run's timeline (${[...new Set(rows.map((y) => y.name))].join(", ")})`, K);
    }
  },

  async stream(x) {
    const sc = "stream";
    const K = { kind: x.k.name };
    const ok = can(x.k, "stream");
    if (ok !== true) return x.R.skip(sc, "stream", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const cmd = "for i in 1 2 3 4; do echo tick$i; sleep 2; done";
    if (x.k.name === "pi") {
      const r = await x.S.session.shell(cmd);
      x.R.check(sc, "shell_streams", r.updates >= 3, `${r.updates} updates at ${JSON.stringify(r.updateTimes)} over ${r.ms} ms`, K);
    }
    const t = await x.S.session.prompt(x.k.name === "codex" ? `Run this shell command: ${cmd}. Then reply with just: done` : toolCall(x, "bash", { command: cmd }), { timeoutMs: 120_000 });
    const call = t.tools.find((c) => /bash|shell/i.test(c.name));
    x.R.check(sc, "tool_streams", (call?.updates ?? 0) >= 2, call ? `${call.updates} updates at ${JSON.stringify(call.updateTimes)}, tool ${call.ms} ms` : "no bash call", { ...K, severity: "warn" });
  },

  async bigOutput(x) {
    const sc = "big_output";
    const K = { kind: x.k.name };
    const ok = can(x.k, "bigOutput");
    if (ok !== true) return x.R.skip(sc, "big_output", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const s = x.S.session;
    if (x.k.name === "pi") {
      const r = await s.shell("seq 1 200000");
      x.R.check(sc, "shell_cut", r.outputLen < 200_000 && r.truncated === true, `${r.ms} ms, ${r.outputLen} chars, truncated ${r.truncated}, fullOutputPath ${r.fullOutputPath}`, K);
      if (r.fullOutputPath) {
        const f = await s.shell(`test -f '${r.fullOutputPath}' && echo present || echo absent`);
        x.R.check(sc, "full_output_reachable", /present/.test(f.output ?? ""), `${r.fullOutputPath} in the sandbox: ${(f.output ?? "").trim()}`, { ...K, severity: "warn" });
      }
    }
    const t = await s.prompt(x.k.name === "codex" ? "Run this shell command: seq 1 200000. Then reply with just the last line of its output." : `${toolCall(x, "bash", { command: "seq 1 200000" })}`.replace("reply with just: done", "reply with just the last number it printed"), { timeoutMs: 180_000 });
    const call = t.tools.find((c) => /bash|shell/i.test(c.name));
    x.R.check(sc, "turn_survives", t.end !== "timeout" && t.errors.length === 0 && !!call, `${t.end} in ${t.turnMs} ms; tool ${call?.ms} ms, ${call?.textLen ?? "?"} chars to the model; answer ${JSON.stringify(t.text.slice(0, 40))}`, K);
    x.R.time(`${x.k.name}_big_output_turn_ms`, t.turnMs);
  },

  async abort(x) {
    const sc = "abort";
    const K = { kind: x.k.name };
    const ok = can(x.k, "abort");
    if (ok !== true) return x.R.skip(sc, "abort", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const s = x.S.session;
    const cmd = "sleep 45; echo late";
    let aborted;
    const turn = s.prompt(x.k.name === "codex" ? `Run this shell command: ${cmd}. Then reply with just: done` : toolCall(x, "bash", { command: cmd }), { timeoutMs: 90_000 });
    // Esc once the tool runs (its line on the screen, its start event), else after 8 s.
    const t0 = now();
    while (now() - t0 < 20_000) {
      await sleep(250);
      const running = x.k.screen ? /sleep 45/.test(s.text?.() ?? "") && x.k.screen.busy.test(s.viewport()) : (s.events ?? []).some((e) => e.type === "tool_execution_start" && e._t > t0) || false;
      if (running || (x.k.name === "codex" && now() - t0 > 8_000)) break;
    }
    await sleep(1000);
    const t = now();
    aborted = await s.abort().catch((e) => ({ error: e.message }));
    const r = await turn;
    const endMs = Math.round(now() - t);
    x.R.under(sc, "abort_ack", aborted.ackMs, x.T.abort, aborted.error ?? "", K);
    x.R.check(sc, "turn_ended", r.end !== "timeout" && endMs < 15_000, `turn ended (${r.end}, aborted=${r.aborted}) ${endMs} ms after the abort`, K);
    x.R.time(`${x.k.name}_abort_ack_ms`, aborted.ackMs);
    x.save?.(`${x.k.name}-wire-03-after-abort`, s.text?.());
    const shellCan = can(x.k, "userShell");
    if (shellCan !== true) return x.R.skip(sc, "process_gone", `${shellCan}: can't look for the sleep`, K);
    await sleep(2000);
    const p = await s.shell("pgrep -f '[s]leep 45' || echo none");
    x.R.check(sc, "process_gone", /none/.test(p.output ?? ""), `pgrep after abort: ${(p.output ?? "").trim().slice(-80)}`, K);
    if (can(x.k, "abortShell") === true && x.k.name === "pi") {
      const b = await s.shell("sleep 30; echo late", { abortAfterMs: 1500 });
      x.R.check(sc, "shell_abort", b.cancelled === true && b.ms < 5000, `abort_bash: ${b.ms} ms, cancelled ${b.cancelled}, ack ${b.abortAckMs} ms`, K);
    }
  },

  async webFetch(x) {
    const sc = "web_fetch";
    const K = { kind: x.k.name };
    const ok = can(x.k, "webFetch");
    if (ok !== true) return x.R.skip(sc, "web_fetch", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const s = x.S.session;
    const rowsBefore = (await toolRows(x, x.S.run, /web_fetch/)).length;
    let calls = 0;
    for (const w of WEB_CASES) {
      // A terminal kind's driver sees the call's heading on the screen, not its result: the result is the journal's.
      const journalFrom = x.k.screen ? (await toolResults(x, x.S.run, /web_fetch/)).length : 0;
      const t = await s.prompt(toolCall(x, "web_fetch", w.args), { timeoutMs: 120_000 });
      const call = t.tools.find((c) => isTool(c.name, "web_fetch"));
      if (call) calls++;
      if (call?.ms != null) x.R.time(`${x.k.name}_web_fetch_ms`, call.ms);
      let body = call?.text ?? "";
      let isError = call?.isError;
      let from = "the driver";
      if (x.k.screen) {
        const j = await nextResult(x, x.S.run, /web_fetch/, journalFrom, x.T.journalWait);
        if (!j) { x.R.skip(sc, w.id, `the terminal driver sees only the call's heading, and the journal holds no web_fetch result for it (${call ? "a call on the screen" : "no call on the screen"})`, K); continue; }
        body = j.text ?? "";
        isError = j.status === "failed";
        from = `the journal (${j.status}${j.refused ? ", refused" : ""})`;
      }
      let res = {};
      try { res = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)); } catch {}
      const isOk = res.ok !== undefined ? res.ok !== false && !isError : !isError && !/error|refused|404/i.test(body.slice(0, 400));
      const pass = (!!call || x.k.screen) && isOk === w.ok && w.expect.test(body);
      x.R.check(sc, w.id, pass, call || x.k.screen ? `result from ${from}: ${call?.ms ?? "?"} ms, isError=${isError}, ok=${res.ok}, status=${res.status}, via=${res.via}, refused=${res.refused ?? ""}, error=${res.error ?? ""}, chars=${res.chars}` : `no web_fetch call; tools ${JSON.stringify(t.tools.map((c) => c.name))} ${t.errors.join("; ")}`, { ...K, severity: w.severity ?? (x.k.screen && !x.k.screen.calibrated ? "warn" : "fail") });
      const spill = /\[Full output: (\/\S+?)( \(|\])/.exec(body)?.[1];
      if (spill && can(x.k, "userShell") === true) {
        const f = await s.shell(`test -f '${spill}' && echo present || echo absent`);
        x.R.check(sc, "spilled_output_readable", /present/.test(f.output ?? ""), `the result was cut and the model pointed at ${spill}; in the sandbox: ${(f.output ?? "").trim().slice(-20)}`, K);
      }
    }
    await sleep(2500);
    const rows = (await toolRows(x, x.S.run, /web_fetch/)).slice(rowsBefore);
    x.R.check(sc, "journaled_server_side", rows.length === calls && calls > 0, `${rows.length} web_fetch timeline rows for ${calls} calls (${rows[0]?.name})`, K);
    for (const r of rows) if (r.ms != null) x.R.time(`${x.k.name}_web_fetch_server_ms`, r.ms);
    if (x.S.egressBlocksExample !== undefined) x.R.check(sc, "runs_past_sandbox_egress", x.S.egressBlocksExample === true, `the sandbox can't reach example.com (${x.S.egressBlocksExample}) yet web_fetch read it`, K);
    const st = stats(x.R.report.timings[`${x.k.name}_web_fetch_ms`] ?? []);
    if (st) x.R.check(sc, "web_fetch_p50", st.p50 <= x.T.webFetch, JSON.stringify(st), K);
  },

  async webSearch(x) {
    const sc = "web_search";
    const K = { kind: x.k.name };
    const ok = can(x.k, "webSearch");
    if (ok !== true) return x.R.skip(sc, "web_search", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const names = x.S.toolNames ?? (x.S.toolNames = await listTools(x));
    const offered = names.some((n) => isTool(n, "web_search"));
    if (!offered) return x.R.check(sc, "offered", x.o["expect-web-search"] ? false : null, `not offered (tools: ${names.join(", ")})`, K);
    x.R.check(sc, "offered", true, names.filter((n) => isTool(n, "web_search")).join(", "), K);
    const before = (await toolRows(x, x.S.run, /web_search/)).length;
    const t = await x.S.session.prompt(toolCall(x, "web_search", { objective: "Find the Node.js release schedule page", queries: ["Node.js release schedule"], n: 3 }), { timeoutMs: 120_000 });
    const call = t.tools.find((c) => isTool(c.name, "web_search"));
    x.R.check(sc, "search_ran", !!call && !call.isError, call ? `${call.ms} ms; ${(call.text ?? "").slice(0, 160)}` : `no web_search call ${t.errors.join("; ")}`, K);
    await sleep(2500);
    const rows = (await toolRows(x, x.S.run, /web_search/)).slice(before);
    x.R.check(sc, "journaled_server_side", rows.length >= 1, `${rows.length} web_search rows`, K);
    // Which provider answered, from the result the server journaled (a terminal driver sees only the call's heading),
    // else the driver's. Its booking is read by `stop`, once the run has ended: tools_usd is null while a run is at work.
    const journaled = (await toolResults(x, x.S.run, /web_search/)).slice(before).find((y) => y.done)?.text;
    if (call || journaled) x.S.search = { provider: searchProvider(journaled) ?? searchProvider(call?.text) };
  },

  async paneTools(x) {
    const sc = "pane_tools";
    const K = { kind: x.k.name };
    const ok = can(x.k, "toolList");
    if (ok !== true) return x.R.skip(sc, "tool_list", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const names = x.S.toolNames ?? (x.S.toolNames = await listTools(x));
    x.R.check(sc, "listed", names.length > 0, names.join(", "), { ...K, severity: x.k.screen && !x.k.screen.calibrated ? "warn" : "fail" });
    for (const op of ["read", "write", "edit", "bash", "web_fetch"]) {
      if (x.k.name === "codex" && op !== "web_fetch") continue;
      const want = x.k.tools[op].replace(/^.*\./, "");
      x.R.check(sc, `offers_${op}`, names.some((n) => isTool(n, want)), `${want} in the model's list`, { ...K, severity: x.k.screen && !x.k.screen.calibrated ? "warn" : "fail" });
    }
    if (x.k.mcpServers || can(x.k, "mcpServers") === true) {
      const servers = await x.S.session.mcpServers().catch((e) => [`error ${e.message}`]);
      x.S.mcpServers = servers;
      x.R.check(sc, "mcp_servers", servers.includes("agentrun"), servers.join(", "), K);
    }
    if (x.o.repo) {
      const t = await x.S.session.prompt(`Call the tool ${x.k.tools.web_fetch.replace("web_fetch", "push_branch")} once with arguments {"branch":"autoqa-test"}. Then reply with what it said, in one line.`, { timeoutMs: 120_000 });
      const call = t.tools.find((c) => isTool(c.name, "push_branch"));
      x.R.check(sc, "push_branch_refusal_reads", !call || call.isError ? /GitHub App|token|Nothing was pushed|refus/i.test(`${call?.text ?? ""} ${t.text}`) : true, call ? `${(call.text || t.text).slice(0, 200)}` : `no call: ${t.text.slice(0, 120)}`, { ...K, severity: "warn" });
    }
  },

  async sessions(x) {
    const sc = "sessions";
    const K = { kind: x.k.name };
    const ok = can(x.k, "sessions");
    if (ok !== true) return x.R.skip(sc, "sessions", ok, K);
    if (!x.S.session) return x.R.skip(sc, "needs_start", "no session", K);
    const s = x.S.session;
    const a = await s.conversation();
    const n = await s.newConversation();
    const b = await s.conversation();
    x.R.check(sc, "new_conversation", n.ok && b.id && b.id !== a.id, `${n.ms} ms, ${a.id} -> ${b.id}`, K);
    if (x.k.name === "pi") {
      // pi runs as the runner's user: the pane's front takes only what `agentrun pi` sends (PI_CLIENT_COMMANDS), so a
      // command that names a runner path (switch_session, export_html, fork, clone) is refused before pi sees it, and
      // get_state's answer carries no session file path. The probe names a path that doesn't exist, so a front that
      // let it through still changes nothing.
      x.R.check(sc, "runner_paths_hidden", a.file === undefined && b.file === undefined, a.file || b.file ? "get_state carries the session file's runner path" : "no sessionFile in get_state", K);
      for (const probe of [{ type: "switch_session", sessionPath: "/nonexistent/autoqa-session.jsonl" }, { type: "export_html", outputPath: "/nonexistent/autoqa.html" }]) {
        const r = await s.ask(probe, 10_000).catch((e) => ({ success: undefined, error: e.message }));
        x.R.check(sc, `front_refuses_${probe.type}`, r.success === false && /not taken from a pane's client/.test(r.error ?? ""), `success=${r.success} ${String(r.error ?? "").slice(0, 160)}`, K);
      }
    }
  },

  async agentMcp(x) {
    const sc = "agent_mcp";
    const K = { kind: x.k.name };
    if (!x.o["mcp-url"]) return x.R.skip(sc, "configured", "no --mcp-url", K);
    // This run's own name (--mcp-name and the tag), saved only if no server has it: an existing server is never
    // overwritten, and cleanup deletes only the name recorded here, after this run's PUT made it.
    const name = mcpName(x.o["mcp-name"], x.tag);
    // One server for every kind of the run (x.shared), its tools as the PUT listed them.
    if (!x.shared.mcp) {
      const have = await x.c.api("GET", `/settings/mcp-servers/${name}`);
      if (have.status !== 404) {
        x.shared.mcp = { refused: have.ok ? `an MCP server named ${name} already exists: not overwritten, not deleted` : `GET /settings/mcp-servers/${name} ${have.status}: whether the name is taken is unknown, so nothing was saved` };
        return x.R.check(sc, "server_name_free", false, x.shared.mcp.refused, K);
      }
      const put = await x.c.api("PUT", `/settings/mcp-servers/${name}`, { url: x.o["mcp-url"] });
      x.R.check(sc, "server_saved", put.ok, `PUT /settings/mcp-servers/${name} ${put.status}`, K);
      if (!put.ok) { x.shared.mcp = { refused: `the PUT answered ${put.status}` }; return; }
      x.R.created("mcp_server", name);
      x.shared.mcp = { tools: (put.json?.tools ?? put.json?.server?.tools ?? []).map((t) => (typeof t === "string" ? t : t.name)).filter(Boolean) };
    }
    if (x.shared.mcp.refused) return x.R.skip(sc, "server_saved", `no server for this kind: ${x.shared.mcp.refused}`, K);
    if (!x.shared.mcp.tools.length) return x.R.check(sc, "server_tools_listed", false, `the PUT listed no tools for ${name}: nothing to grant`, K);
    const tools = x.shared.mcp.tools.slice(0, 6).map((t) => `mcp:${name}/${t}`);
    const agent = await makeAgent(x, sc, `${x.tag}-${x.k.name}-mcp`, { tools });
    if (!agent) return;
    const run = await startPane(x, sc, agent.id, "autoqa agent mcp");
    if (!run) return;
    const up = await waitUp(x, run.runId);
    if (up.status !== 101) return x.R.check(sc, "pane_up", false, `attach ${up.status}`, K);
    const s = await x.k.open(x.c, run.runId, { log: x.log });
    const y = { ...x, S: { session: s, run: run.runId } };
    let exposed;
    if (can(x.k, "mcpServers") === true) {
      const servers = await s.mcpServers().catch((e) => [String(e.message)]);
      exposed = servers.includes(name);
      x.R.check(sc, "pane_exposes_agent_mcp", exposed, `MCP servers: ${servers.join(", ")}`, K);
    } else {
      const names = await listTools(y);
      exposed = names.some((n) => n.includes(name));
      x.R.check(sc, "pane_exposes_agent_mcp", exposed, `tools: ${names.join(", ")}`, K);
    }
    s.close();
    await x.c.api("POST", `/runs/${run.runId}/stop`, {});
  },

  /** Idle: with every session closed the pane parks and lets its claim go, and on the computers provider that releases its
   *  sandbox (no suspend): an idle pane holds none. Opt-in (--idle-wait-s), since it waits out the server's idle time. */
  async idle(x) {
    const sc = "idle";
    const K = { kind: x.k.name };
    const waitS = Number(x.o["idle-wait-s"] ?? 0);
    if (!waitS) return x.R.skip(sc, "idle_released", "not asked for (--idle-wait-s)", K);
    if (!x.S.run) return x.R.skip(sc, "needs_start", "no pane", K);
    x.S.session?.close?.();
    x.S.session = undefined;
    const t = now();
    let j = {};
    const seen = [];
    while (now() - t < waitS * 1000) {
      j = (await x.c.api("GET", `/runs/${x.S.run}`)).json ?? {};
      const key = `${j.status}/${j.state}/${j.claim ? "claimed" : "unclaimed"}/${j.computer?.state ?? "-"}`;
      if (key !== seen.at(-1)?.key) seen.push({ ms: Math.round(now() - t), key });
      if (j.state === "parked" && !j.claim) break;
      if (["cancelled", "completed", "failed"].includes(j.status)) break;
      await sleep(2000);
    }
    const parked = j.state === "parked" && !j.claim;
    x.R.check(sc, "idle_released", parked, `${parked ? `parked, claim let go after ${Math.round((now() - t) / 1000)} s` : `not released in ${waitS} s`}: ${seen.map((y) => `${y.ms}ms ${y.key}`).join(" -> ")}`, { ...K, severity: "warn" });
    if (!parked) return;
    const look = await x.sandboxes?.({ runs: [x.S.run] });
    if (!look) return x.R.skip(sc, "idle_holds_no_sandbox", "no Archil key: the run's sandbox can't be listed", K);
    const held = look.events.filter((e) => e.event === "listed");
    const provider = held.filter((e) => e.scheme === "provider");
    // The provider releases (FAIL if one is left); an earlier pane server pauses its sandbox instead (a WARN).
    x.R.check(sc, "idle_holds_no_sandbox", held.length === 0, held.length ? held.map((e) => `${e.id} (${e.scheme}, ${e.status})`).join("; ") + (provider.length ? "" : ": pause, not release") : "none", { ...K, severity: provider.length ? "fail" : "warn" });
  },

  async stop(x) {
    const sc = "stop";
    const K = { kind: x.k.name };
    if (!x.S.run) return x.R.skip(sc, "needs_start", "no pane", K);
    const s = x.S.session ?? await x.k.open(x.c, x.S.run, { hello: { pty: "last" }, log: x.log });
    const t = now();
    const r = await x.c.api("POST", `/runs/${x.S.run}/stop`, {});
    x.R.check(sc, "stop_answered", r.ok, `POST stop ${r.status}`, K);
    let status;
    const gone = await (async () => { while (now() - t < x.T.stop) { status = (await x.c.api("GET", `/runs/${x.S.run}`)).json?.status; if (["cancelled", "completed", "failed"].includes(status)) return Math.round(now() - t); await sleep(300); } return null; })();
    x.R.under(sc, "run_ended", gone, x.T.stop, `status ${status}`, K);
    if (x.S.search) await searchBooked(x, gone !== null);
    const tc = now();
    while (!s.closed && now() - tc < x.T.clientClosed) await sleep(200);
    x.R.check(sc, "attached_client_closed", s.closed, `client closed=${s.closed} ${Math.round(now() - tc)} ms after the run read ended`, { ...K, severity: "warn" });
    x.R.time(`${x.k.name}_stop_client_closed_ms`, s.closed ? Math.round(now() - tc) : null);
    const after = await x.c.probe(x.S.run, x.k.attach);
    x.R.check(sc, "attach_after_stop_refused", after !== 101, `handshake ${after}`, K);
    x.S.session = undefined;
  },
};

/** serve's keyless web_search providers (packages/serve/src/tool-plane.ts KEYLESS): no key and no price, so $0 is their
 *  booking. Any other provider is paid, and its search shows in tools_usd. */
const KEYLESS_SEARCH = new Set(["firecrawl-keyless", "exa-keyless"]);

/** The `provider` of a web_search result, or undefined. */
function searchProvider(text) {
  try { return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).provider; } catch { return undefined; }
}

/** web_search/booked, read once the run has ended: tools_usd must be a number then, above $0 unless the search was keyless. */
async function searchBooked(x, ended) {
  const K = { kind: x.k.name, severity: "warn" };
  const { provider } = x.S.search;
  x.S.search = undefined;
  if (!ended) return x.R.skip("web_search", "booked", "the run did not end: tools_usd is read only once it has", K);
  const usd = (await x.c.api("GET", `/runs/${x.S.run}`)).json?.cost?.tools_usd;
  const keyless = KEYLESS_SEARCH.has(provider);
  const pass = typeof usd === "number" && (keyless ? usd >= 0 : usd > 0);
  x.R.check("web_search", "booked", pass, `after the run ended: cost.tools_usd=${usd}, provider ${provider ?? "unknown"} (${keyless ? "keyless, $0 is its booking" : "paid, its price must show"})`, K);
}

/** web_search/booked as a skip, for a kind whose search ran and whose `stop` never judged its booking (left out by --only
 *  or --skip, the kind's scenarios cut short, or a crash before it read the cost): never a check silently missing. */
export function searchUnjudged(x) {
  if (!x.S.search) return;
  x.S.search = undefined;
  x.R.skip("web_search", "booked", "the stop scenario did not judge it: tools_usd is read only once the run has ended, and the run's stop did not run (--only, --skip, or the kind's scenarios stopped first)", { kind: x.k.name, severity: "warn" });
}

/** The tool names the model says it has (asked, one line). */
async function listTools(x) {
  const t = await x.S.session.prompt("List the exact names of every tool you can call, comma-separated on one line, nothing else.", { timeoutMs: 120_000 });
  const text = t.text || (x.S.session.text?.().split("\n").slice(-15).join(" ") ?? "");
  return [...new Set(text.split(/[,\n]/).map((n) => n.trim().replace(/^[`*\-•⏺ ]+|[`*. ]+$/g, "").replace(/^functions\./, "")).filter((n) => /^[\w.:-]{2,80}$/.test(n)))];
}

export const PLAN = ["start", "join", "reattach", "prompt", "tools", "stream", "bigOutput", "abort", "webFetch", "webSearch", "paneTools", "sessions", "agentMcp", "idle", "stop"];
