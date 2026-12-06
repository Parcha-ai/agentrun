// The real CLI in tmux, as a person runs it: `agentrun <kind word>` cold on a new agent, a prompt, an Esc, a resize, a
// second terminal joining, leaving, `--run`. Each step's screen is saved for the grader (GRADER.md). The CLI reads the
// token from where the harness was told (a file's variable or an env variable), by name, in its own process only.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mask, now, sleep } from "./core.mjs";
import { makeAgent } from "./scenarios.mjs";

/** What the join check asks A after a second terminal joined: its earlier reply token, or NONE. */
export const RECALL_QUESTION = "What exact text did I ask you to reply with earlier in this conversation? Answer with only that text, or NONE.";

/** A's answer to the last RECALL_QUESTION on its screen: "kept" (its earlier token), "lost" (NONE), or undefined while
 *  none is drawn. Only what follows the question counts: the question itself ends "or NONE.", and the screen above it
 *  holds the token from the earlier turn. */
export function recallAnswer(screen, mark) {
  const at = screen.lastIndexOf(RECALL_QUESTION);
  if (at < 0) return undefined;
  const answer = screen.slice(at + RECALL_QUESTION.length);
  if (answer.includes(mark)) return "kept";
  if (/\bNONE\b/.test(answer)) return "lost";
  return undefined;
}

export function tuiKit(o, out, tag) {
  // Every path the launcher names is made absolute against the harness's own cwd first: launch.sh cds into the TUI's
  // directory before it runs the CLI, and tmux starts it from its own cwd. A bare --node (no slash) stays a PATH lookup.
  const cli = o.cli ? resolve(o.cli) : "";
  const node = o.node?.includes("/") ? resolve(o.node) : o.node;
  const launch = resolve(out, "launch.sh");
  const tokenLines = o["token-env"]
    ? `export AGENTRUN_API_KEY="$${o["token-env"]}"`
    : `set -a; . ${JSON.stringify(resolve(o["token-file"] ?? ""))}; set +a\nexport AGENTRUN_API_KEY="$${o["token-var"]}"; unset ${o["token-var"]}`;
  writeFileSync(launch, `#!/bin/bash\n# launch.sh CWD agentrun-args...: the CLI against ${o.base}, the token read by name into this child only.\nC=$1; shift\n${tokenLines}\nexport AGENTRUN_BASE_URL=${JSON.stringify(o.base)} XDG_CONFIG_HOME=${JSON.stringify(resolve(out, "cfg"))}\ncd "$C" && exec ${JSON.stringify(node)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o700 });
  const tmux = (...a) => spawnSync("tmux", a, { encoding: "utf8" });
  const sessions = [];
  const screen = (s, hist = 0) => mask(tmux("capture-pane", "-p", "-t", s, ...(hist ? ["-S", `-${hist}`] : [])).stdout ?? "");
  const save = (s, name) => writeFileSync(join(out, "screens", `${name}.txt`), screen(s));
  const start = (name, cwd, args, { x = 160, y = 45 } = {}) => {
    const s = `${o["tmux-prefix"]}${tag}-${name}`;
    tmux("new-session", "-d", "-s", s, "-x", String(x), "-y", String(y), `${launch} ${cwd} ${args}; echo EXIT=$?; sleep 3600`);
    sessions.push(s);
    return { s, t0: now() };
  };
  const until = async (s, test, ms = 120_000, from = now()) => { for (const end = now() + ms; now() < end;) { if (test(screen(s, 300))) return Math.round(now() - from); await sleep(100); } return null; };
  const keys = (s, ...k) => tmux("send-keys", "-t", s, ...k);
  // Leaves as a person does: the kind's leave keys one at a time, none once the CLI has left (its `left` words, or the
  // launcher's EXIT= line). A key sent after it left reaches the launcher's shell: a TUI that quits on the first Ctrl+C
  // (Codex 0.172) would take the second as the shell's SIGINT, and the session would close with its exit text. Whether
  // it left.
  const leave = async (s, leaveKeys, left = /EXIT=/, ms = 3_000) => {
    const gone = (t) => left.test(t) || /EXIT=/.test(t);
    for (const k of leaveKeys) {
      if (gone(screen(s, 300))) return true;
      keys(s, k);
      if ((await until(s, gone, ms)) !== null) return true;
    }
    return gone(screen(s, 300));
  };
  // Enter is sent apart from the text, and again while the text still sits in the composer's last line: under load a
  // TUI (Codex's paste-burst guard) can take an Enter that lands with the typed text as a newline, not a submit.
  const typeLine = async (s, text) => {
    keys(s, "-l", text);
    await sleep(300);
    keys(s, "Enter");
    const head = text.slice(0, 24);
    for (let i = 0; i < 3; i++) {
      await sleep(1200);
      // The composer is near the bottom; a submitted prompt echoed higher up in the history doesn't count.
      const last = screen(s).split("\n").filter((l) => l.trim()).slice(-6).filter((l) => /^\s*[›>❯]/.test(l)).at(-1) ?? "";
      if (!last.includes(head)) return;
      keys(s, "Enter");
    }
  };
  const has = (word) => spawnSync(node, [cli, word, "--help"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, AGENTRUN_BASE_URL: o.base } }).status === 0;
  const killAll = () => { for (const s of sessions) tmux("kill-session", "-t", s); };
  return { launch, tmux, screen, save, start, until, keys, leave, typeLine, has, killAll };
}

/** One kind's TUI walk. */
export async function tuiScenario(x, kit, dir) {
  const sc = "tui";
  const K = { kind: x.k.name };
  const m = x.k.tui;
  if (x.o["no-tui"]) return x.R.skip(sc, "enabled", "--no-tui", K);
  if (kit.tmux("-V").status !== 0) return x.R.skip(sc, "tmux", "no tmux", K);
  if (!kit.has(x.k.word)) return x.R.skip(sc, "cli_has_command", `the CLI at --cli has no \`agentrun ${x.k.word}\``, K);
  const sev = x.k.screen && !x.k.screen.calibrated ? "warn" : "fail";
  const agent = await makeAgent(x, sc, `${x.tag}-${x.k.name}-tui`);
  if (!agent) return;
  const name = (n) => `${x.k.name}-${n}`;
  // Cold: a new agent's first pane, from this terminal.
  const A = kit.start(name("a"), dir, `${x.k.word} --agent ${agent.id}`);
  const draw = await kit.until(A.s, (t) => m.drawn.test(t), 120_000, A.t0);
  const att = await kit.until(A.s, (t) => m.attached.test(t), 60_000, A.t0);
  x.R.under(sc, "cold_first_draw", draw, x.T.tuiFirstDraw, `attached at ${att} ms`, K);
  kit.save(A.s, name("01-cold-first-draw"));
  if (draw === null) { x.R.check(sc, "drawn", false, kit.screen(A.s).slice(-400), K); return; }
  // The run the CLI started: from the API (not every CLI prints it on its first screen), the screen as a fallback.
  const listed = ((await x.c.api("GET", `/runs?agent=${encodeURIComponent(agent.id)}&limit=20`)).json?.runs ?? []).filter((r) => (r.agent_id ?? r.agent) === agent.id);
  const runId = (listed[0]?.run_id ?? listed[0]?.id) ?? /run (\S{36})/.exec(kit.screen(A.s, 300))?.[1];
  if (runId) x.R.created("run", runId, `agent=${agent.id} kind=${x.k.name} tui`);
  await sleep(1500);
  // A prompt.
  const mark = `tui-${x.k.name}-${Math.random().toString(36).slice(2, 6)}`;
  const tp = now();
  await kit.typeLine(A.s, `Reply with exactly: ${mark}`);
  const replied = await kit.until(A.s, (t) => t.split(mark).length - 1 >= 2, 120_000, tp);
  x.R.check(sc, "prompt_answered", replied !== null, `${replied} ms`, { ...K, severity: sev });
  x.R.time(`${x.k.name}_tui_reply_ms`, replied);
  await sleep(1500);
  kit.save(A.s, name("02-reply"));
  // Esc stops a running turn.
  await kit.typeLine(A.s, `Use the ${x.k.tools.bash} tool to run exactly: sleep 40; echo late`);
  const busy = await kit.until(A.s, (t) => m.busy.test(t) && /sleep 40/.test(t), 60_000);
  await sleep(1500);
  kit.save(A.s, name("03-tool-running"));
  const te = now();
  kit.keys(A.s, "Escape");
  const stopped = await kit.until(A.s, (t) => m.interrupted.test(t) || !m.busy.test(t), 20_000, te);
  x.R.check(sc, "esc_stops_turn", busy !== null && stopped !== null, `busy seen ${busy !== null}; stopped ${stopped} ms after Esc`, { ...K, severity: sev });
  x.R.time(`${x.k.name}_tui_esc_ms`, stopped);
  await sleep(1500);
  kit.save(A.s, name("04-after-esc"));
  kit.tmux("resize-window", "-t", A.s, "-x", "90", "-y", "30");
  await sleep(1500);
  kit.save(A.s, name("05-resized-90x30"));
  kit.tmux("resize-window", "-t", A.s, "-x", "160", "-y", "45");
  // A second terminal joins.
  const B = kit.start(name("b"), dir, `${x.k.word} --agent ${agent.id}`);
  const bDraw = await kit.until(B.s, (t) => m.drawn.test(t), 60_000, B.t0);
  x.R.under(sc, "join_first_draw", bDraw, x.T.tuiJoinDraw, "", K);
  await sleep(2000);
  kit.save(B.s, name("06-second-tui"));
  // A asks for the earlier token after B joined: is A's conversation still the one the session holds?
  const tq = now();
  await kit.typeLine(A.s, RECALL_QUESTION);
  const kept = await kit.until(A.s, (t) => recallAnswer(t, mark) !== undefined, 120_000, tq);
  const answer = recallAnswer(kit.screen(A.s, 300), mark);
  x.R.check(sc, "first_tui_context_kept_after_join", answer === "kept", `${kept} ms; A's answer ${answer === "kept" ? "kept the earlier token" : answer === "lost" ? "lost it (NONE)" : "never came"}`, { ...K, severity: sev });
  await sleep(1500);
  kit.save(A.s, name("07-first-after-join"));
  kit.save(B.s, name("07b-second-sees-first"));
  // B leaves; the exit text says how to come back.
  await kit.leave(B.s, m.leaveKeys, m.left);
  const bExit = await kit.until(B.s, (t) => /EXIT=/.test(t), 20_000);
  const bTxt = kit.screen(B.s, 100);
  x.R.check(sc, "leave_says_how_to_return", bExit !== null && /--run/.test(bTxt), bTxt.split("\n").filter((l) => /agentrun/.test(l)).slice(-2).join(" | "), K);
  kit.save(B.s, name("08-leave"));
  if (runId) {
    const R = kit.start(name("r"), dir, `${x.k.word} --run ${runId}`);
    const rDraw = await kit.until(R.s, (t) => m.drawn.test(t), 60_000, R.t0);
    x.R.under(sc, "run_flag_first_draw", rDraw, x.T.tuiJoinDraw, "", K);
    await sleep(2000);
    kit.save(R.s, name("09-run-flag"));
    await kit.leave(R.s, m.leaveKeys, m.left);
  }
  await kit.leave(A.s, m.leaveKeys, m.left);
  await kit.until(A.s, (t) => /EXIT=/.test(t), 10_000);
  if (runId) await x.c.api("POST", `/runs/${runId}/stop`, {});
}

/** Wakes a parked pane (`--park-run KIND:RUN`, idle past the server's park) with `agentrun <word> --run`, timed. */
export async function parkScenario(x, kit, dir, runId) {
  const sc = "park";
  const K = { kind: x.k.name };
  const j = (await x.c.api("GET", `/runs/${runId}`)).json ?? {};
  if (j.claim) return x.R.check(sc, "parked", null, `run ${runId} is not parked (claimed)`, K);
  const W = kit.start(`${x.k.name}-wake`, dir, `${x.k.word} --run ${runId}`);
  const draw = await kit.until(W.s, (t) => x.k.tui.drawn.test(t), 120_000, W.t0);
  x.R.under(sc, "wake_first_draw", draw, x.T.wake, "", K);
  let claimedAt = null;
  for (let t = now(); now() - t < 60_000;) { if ((await x.c.api("GET", `/runs/${runId}`)).json?.claim) { claimedAt = Math.round(now() - W.t0); break; } await sleep(300); }
  x.R.check(sc, "claimed_again", claimedAt !== null, `${claimedAt} ms`, K);
  kit.save(W.s, `${x.k.name}-10-wake`);
  await kit.leave(W.s, x.k.tui.leaveKeys, x.k.tui.left);
}
