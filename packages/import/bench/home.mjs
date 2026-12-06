// A synthetic session home for timing the import: Claude Code, Codex and pi sessions as each writes them, made from a
// seed. The same seed and size make the same files, byte for byte. Nothing in it is copied from a real session: every
// id, word and count comes from the seeded generator below.
//
// What it is shaped to exercise, as a large real history does:
// - a long tail of session sizes (most small, a few hundred times the median), and now and then one very long line
//   (a tool's output), so the pool's ordering, read-ahead and long-line paths are taken;
// - resumed Claude Code sessions that open with an earlier session's records, so dedup finds records another file
//   holds (the pool's dedup-conflict path);
// - Claude Code subagents beside their parent session;
// - Codex rollouts, some compressed as Codex compresses older ones (.jsonl.zst).
//
// makeHome writes the files and returns each session's known answer: what parseHome must total for it.
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";

/** mulberry32: a small seeded generator, enough for sizes and counts. */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
/** A log-normal draw: most values near `median`, a long tail above it. */
const logNormal = (rand, median, sigma) => {
  const u = Math.max(rand(), Number.MIN_VALUE);
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  return median * Math.exp(sigma * z);
};

/** Made-up words, so text has a natural mix of lengths and no real content. */
function vocabulary(rand) {
  const letters = "etaoinshrdlcumwfgypbvkjxqz";
  return Array.from({ length: 2048 }, () => Array.from({ length: int(rand, 2, 11) }, () => letters[Math.floor(Math.pow(rand(), 1.6) * letters.length)]).join(""));
}

/** A uuid-shaped id from the generator (version 4 bits set). */
function uuid(rand) {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16));
  hex[12] = "4";
  hex[16] = "89ab"[Math.floor(rand() * 4)];
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
const CLAUDE_MODELS = ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"];
const CODEX_MODELS = ["gpt-5", "gpt-5-codex"];
const PI_MODELS = ["claude-sonnet-4-5", "gpt-5"];

export const DEFAULTS = {
  seed: 1,
  sessions: 200,
  /** Median session size in bytes. */
  median: 160 * 1024,
  /** Spread of the log-normal size draw: 1.6 puts the top 1% near 40x the median. */
  sigma: 1.6,
  /** No session over this many bytes. */
  most: 256 * 1024 * 1024,
  /** Shares of sessions by source; the rest of 1 is pi. */
  claude: 0.6,
  codex: 0.3,
  /** Of Claude Code sessions, the share resumed from an earlier one (opening with its records). */
  resumed: 0.15,
  /** Of Claude Code sessions, the share with subagents. */
  subagents: 0.2,
  /** Of Codex rollouts, the share compressed (.jsonl.zst). */
  compressed: 0.3,
  /** Of messages, the share carrying a long tool output. */
  longLines: 0.004,
};

/**
 * Writes a synthetic home under `home` and returns its known answers, one per top-level session:
 * `{ source, id, turns, calls, subagents, tokens: { input, output, cacheRead, cacheWrite } }`, plus `bytes` written.
 */
export async function makeHome(home, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const rand = random(o.seed);
  const words = vocabulary(rand);
  const text = (bytes) => {
    let out = "";
    while (out.length < bytes) out += `${words[Math.floor(Math.pow(rand(), 2) * words.length)]} `;
    return out.slice(0, Math.max(1, bytes));
  };
  const textBytes = () => (rand() < o.longLines ? int(rand, 64 * 1024, 2 * 1024 * 1024) : Math.round(logNormal(rand, 600, 1.2)));
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  const answers = [];
  /** Small Claude Code sessions a later one may resume, by project: Claude Code resumes in the session's own project
   *  directory, and the import reads a project's files in their modification order. */
  const claudeDone = new Map();
  let bytes = 0;
  let mtime = 1_700_000_000;

  /** Streams JSONL records to `file`, returns the bytes written. */
  async function write(file, records) {
    await mkdir(dirname(file), { recursive: true });
    const out = createWriteStream(file);
    let n = 0;
    for (const record of records) {
      const line = `${JSON.stringify(record)}\n`;
      n += Buffer.byteLength(line);
      if (!out.write(line)) await new Promise((go) => out.once("drain", go));
    }
    await new Promise((done, fail) => out.end((error) => (error ? fail(error) : done())));
    // The import reads files in their modification order: each later file is newer.
    mtime += 60;
    await utimes(file, mtime, mtime);
    bytes += n;
    return n;
  }

  const answer = (source, id) => ({ source, id, turns: 0, calls: 0, subagents: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const add = (into, usage) => {
    into.calls += 1;
    for (const k of Object.keys(into.tokens)) into.tokens[k] += usage[k];
  };

  /** A Claude Code session's records up to about `target` bytes; its requests counted into `into`. */
  function claudeRecords(session, day, target, into, { sidechain = false, prefix = [] } = {}) {
    const records = [...prefix];
    let size = prefix.reduce((n, r) => n + JSON.stringify(r).length, 0);
    let t = day + int(rand, 0, DAY / 2);
    const model = CLAUDE_MODELS[int(rand, 0, CLAUDE_MODELS.length - 1)];
    let parent = prefix.length ? prefix[prefix.length - 1].uuid : null;
    // At least one record of its own: a resumed file of copies alone is no session of its own.
    for (let own = 0; own === 0 || size < target; own++) {
      const u = { parentUuid: parent, isSidechain: sidechain, sessionId: session, cwd: "/work/bench", type: "user", uuid: uuid(rand), timestamp: new Date((t += int(rand, 2_000, 90_000))).toISOString(), message: { role: "user", content: text(textBytes()) } };
      const usage = { input: int(rand, 1, 4_000), output: int(rand, 1, 3_000), cacheRead: int(rand, 0, 200_000), cacheWrite: int(rand, 0, 20_000) };
      const a = {
        parentUuid: u.uuid, isSidechain: sidechain, sessionId: session, cwd: "/work/bench", type: "assistant", uuid: uuid(rand), requestId: `req_${uuid(rand)}`,
        timestamp: new Date((t += int(rand, 1_000, 60_000))).toISOString(),
        message: { id: `msg_${uuid(rand)}`, role: "assistant", model, content: [{ type: "text", text: text(textBytes()) }], usage: { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: usage.cacheWrite } },
      };
      records.push(u, a);
      size += JSON.stringify(u).length + JSON.stringify(a).length;
      parent = a.uuid;
      if (!sidechain) into.turns += 1;
      add(into, usage);
    }
    return records;
  }

  for (let i = 0; i < o.sessions; i++) {
    const day = START + Math.floor((i / o.sessions) * 330) * DAY;
    const target = Math.min(o.most, Math.max(2048, Math.round(logNormal(rand, o.median, o.sigma))));
    const pick = rand();
    if (pick < o.claude) {
      const id = uuid(rand);
      const into = answer("claude-code", id);
      const project = `-work-bench-p${int(rand, 1, 6)}`;
      // A resumed session opens with an earlier session's records, as Claude Code writes one; those count in the earlier.
      const earlier = claudeDone.get(project) ?? [];
      const from = earlier.length && rand() < o.resumed ? earlier[int(rand, 0, earlier.length - 1)] : undefined;
      const prefix = from ? from.records.slice(0, 2 * int(rand, 1, Math.max(1, Math.floor(from.records.length / 2)))) : [];
      const records = claudeRecords(id, day, target, into, { prefix });
      await write(join(home, ".claude", "projects", project, `${id}.jsonl`), records);
      if (rand() < o.subagents) {
        for (let k = int(rand, 1, 3); k > 0; k--) {
          const child = claudeRecords(id, day, Math.round(target / int(rand, 2, 8)), into, { sidechain: true });
          await write(join(home, ".claude", "projects", project, id, "subagents", `agent-${uuid(rand).slice(0, 8)}.jsonl`), child);
          into.subagents += 1;
        }
      }
      answers.push(into);
      // Kept for a later resume only when small, so the generator's memory stays bounded.
      if (records.length <= 400 && !from) claudeDone.set(project, [...earlier, { records }]);
    } else if (pick < o.claude + o.codex) {
      const id = uuid(rand);
      const into = answer("codex", id);
      const t0 = day + int(rand, 0, DAY / 2);
      const date = new Date(t0);
      const stamp = date.toISOString().slice(0, 19).replaceAll(":", "-");
      const file = join(home, ".codex", "sessions", String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, "0"), String(date.getUTCDate()).padStart(2, "0"), `rollout-${stamp}-${id}.jsonl`);
      const model = CODEX_MODELS[int(rand, 0, CODEX_MODELS.length - 1)];
      let t = t0;
      const iso = () => new Date((t += int(rand, 1_000, 60_000))).toISOString();
      const records = [
        { timestamp: iso(), type: "session_meta", payload: { id, timestamp: new Date(t0).toISOString(), cwd: "/work/bench", originator: "codex_cli_rs", cli_version: "0.172.0", model_provider: "openai" } },
        { timestamp: iso(), type: "turn_context", payload: { cwd: "/work/bench", model, effort: "medium" } },
      ];
      const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
      let size = 0;
      while (size < target) {
        const cached = int(rand, 0, 150_000);
        const last = { input_tokens: cached + int(rand, 1, 8_000), cached_input_tokens: cached, output_tokens: int(rand, 1, 4_000), reasoning_output_tokens: 0 };
        last.reasoning_output_tokens = int(rand, 0, last.output_tokens);
        last.total_tokens = last.input_tokens + last.output_tokens;
        for (const k of Object.keys(total)) total[k] += last[k];
        const round = [
          { timestamp: iso(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: text(textBytes()) }] } },
          { timestamp: iso(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: text(textBytes()) }] } },
          { timestamp: iso(), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: { ...total } } } },
        ];
        records.push(...round);
        size += round.reduce((n, r) => n + JSON.stringify(r).length, 0);
        into.turns += 1;
        add(into, { input: last.input_tokens - cached, output: last.output_tokens, cacheRead: cached, cacheWrite: 0 });
      }
      await write(file, records);
      if (rand() < o.compressed) {
        // Codex's own compression of an older rollout: the .zst replaces the plain file.
        const plain = await readFile(file);
        await writeFile(`${file}.zst`, zstdCompressSync(plain));
        await rm(file);
        await utimes(`${file}.zst`, mtime, mtime);
      }
      answers.push(into);
    } else {
      const id = uuid(rand);
      const into = answer("pi", id);
      const t0 = day + int(rand, 0, DAY / 2);
      const stamp = new Date(t0).toISOString().replaceAll(":", "-").replace(".", "-");
      let t = t0;
      const model = PI_MODELS[int(rand, 0, PI_MODELS.length - 1)];
      const records = [{ type: "session", id, cwd: "/work/bench", timestamp: new Date(t0).toISOString() }];
      let size = 0;
      while (size < target) {
        const ut = (t += int(rand, 2_000, 90_000));
        const at = (t += int(rand, 1_000, 60_000));
        const usage = { input: int(rand, 1, 4_000), output: int(rand, 1, 3_000), cacheRead: int(rand, 0, 200_000), cacheWrite: int(rand, 0, 20_000) };
        const round = [
          { type: "message", timestamp: new Date(ut).toISOString(), message: { role: "user", content: text(textBytes()), timestamp: ut } },
          { type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", provider: "bench", model, content: [{ type: "text", text: text(textBytes()) }], stopReason: "stop", usage: { ...usage, totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite } } },
        ];
        records.push(...round);
        size += round.reduce((n, r) => n + JSON.stringify(r).length, 0);
        into.turns += 1;
        add(into, usage);
      }
      await write(join(home, ".pi", "agent", "sessions", "--work-bench--", `${stamp}_${id}.jsonl`), records);
      answers.push(into);
    }
  }
  return { answers, bytes };
}
