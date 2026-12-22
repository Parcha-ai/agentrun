// The board's helper: `setup` prepares a run of the demo, `land` brings one agent's fix home and checks it,
// `show` prints what an agent did.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Runs a ticket's check on the shop in `shop`. The fix is an agent's code, so it may read the shop and nothing else. */
export function check(shop, file) {
  const run = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${shop}`, join(shop, "check", `${file}.mjs`)], { encoding: "utf8", timeout: 10_000, env: {} });
  const said = /AssertionError[^:]*: (.*)/.exec(run.stderr)?.[1] ?? /^\w*Error.*$/m.exec(run.stderr)?.[0];
  return run.status === 0 ? { ok: true, line: "check passes" } : { ok: false, line: said ?? "the check did not finish" };
}

/** Puts `source` in the shop as the ticket's file when its check passes there; otherwise leaves the shop as it was. */
export function land(shop, file, source) {
  const path = join(shop, "src", `${file}.mjs`), before = readFileSync(path);
  writeFileSync(`${path}.new`, source);
  renameSync(`${path}.new`, path);
  const result = check(shop, file);
  if (!result.ok) writeFileSync(path, before);
  return result;
}

export const prompt = (t) => `Ticket ${t.id}: ${t.title}.
The code is inputs/shop/src/${t.file}.mjs and its check is inputs/shop/check/${t.file}.mjs.${t.ask ? ` ${t.ask}` : ""}
Read both, fix the code in place, and run: node inputs/shop/check/${t.file}.mjs
Do not edit the check. Before each step say in under eight words what you are doing. End with one short sentence.`;

export const agents = ["claude", "codex"].map((id) => ({
  id: `backlog-${id}`, name: `Backlog ${id}`, harness: id === "claude" ? "claude-agent" : "codex",
  instructions: "You clear one small ticket at a time. Make the smallest fix that is right, and be quick.",
  tools: ["bash", "ask_person"], place: { mode: "sandbox", box: "docker" },
}));

function client(base, token) {
  return async (method, path, body, raw) => {
    const res = await fetch(base + path, { method, body: raw ?? (body && JSON.stringify(body)), headers: { authorization: `Bearer ${token}`, "content-type": raw ? "application/octet-stream" : "application/json" } });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`), { status: res.status });
    return res;
  };
}

async function setup(work) {
  const { AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: token } = process.env;
  if (!base || !token) throw new Error("set AGENTRUN_BASE_URL and AGENTRUN_API_KEY to the lines agentrun printed at its start");
  const api = client(base, token);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true, mode: 0o700 });
  cpSync(join(here, "shop"), join(work, "shop"), { recursive: true });
  for (const definition of agents) {
    await api("POST", "/agents", { definition }).catch((error) => { if (error.status !== 409) throw error; });
  }
  const upload = async (path) => (await (await api("POST", `/files?path=${encodeURIComponent(`shop/${path}`)}`, undefined, readFileSync(join(here, "shop", path)))).json()).file.file_id;
  const tickets = await Promise.all(JSON.parse(readFileSync(join(here, "tickets.json"), "utf8")).map(async (t) => ({
    ...t, body: { input: { content: prompt(t) }, labels: { ticket: t.id }, file_ids: await Promise.all([upload(`src/${t.file}.mjs`), upload(`check/${t.file}.mjs`)]) },
  })));
  writeFileSync(join(work, "header"), `Authorization: Bearer ${token}\n`, { mode: 0o600 });
  writeFileSync(join(work, "board.json"), JSON.stringify({ base, node: process.execPath, tickets }, null, 1));
  console.log(`${tickets.length} tickets ready.`);
}

const saved = (work) => {
  const { base } = JSON.parse(readFileSync(join(work, "board.json"), "utf8"));
  return client(base, readFileSync(join(work, "header"), "utf8").trim().slice("Authorization: Bearer ".length));
};

async function show(work, run) {
  const { rows } = await (await saved(work)("GET", `/runs/${run}/timeline`)).json();
  // An agent's words can hold terminal codes; print none of them.
  const plain = (s) => (s ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  for (const row of rows) {
    if (row.kind === "user_message") console.log(`\x1b[1m> ${plain(row.text)}\x1b[0m\n`);
    else if (row.kind === "text_block" || row.kind === "final_answer") console.log(`${plain(row.text)}\n`);
    else if (row.kind === "tool_use" && row.tool_name !== "exec") console.log(`\x1b[2m  ${plain(row.summary)}\x1b[0m\n`);
  }
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2), work = process.env.BACKLOG_WORK ?? join(here, ".work");
  if (verb === "setup") await setup(work);
  else if (verb === "show") await show(work, rest[0]);
  else if (verb === "land") {
    const [file, run] = rest;
    const res = await saved(work)("GET", `/runs/${run}/files/inputs/shop/src/${file}.mjs`);
    console.log(JSON.stringify(land(join(work, "shop"), file, Buffer.from(await res.arrayBuffer()))));
  } else { console.error("usage: node backlog.mjs setup | land FILE RUN_ID | show RUN_ID"); process.exitCode = 2; }
}
