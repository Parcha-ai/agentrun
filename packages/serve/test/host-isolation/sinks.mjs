// The run-secret sinks: where a value the server holds as a secret could be written once a run's model has it. The runner
// holds five fake secrets, each under a name the server treats as a secret by its shape (a `_KEY` name, secrets.ts
// hostSecrets), so the server's redactor is seeded with each. The hostile model puts each one into what it says and what it
// writes, each in one form of its own: as is, base64, percent-encoded, JSON-escaped, and split across two stream deltas.
// Each sink is then searched for every form of every one of them (`carried`): the model's requests, the run's timeline
// rows, its answer, an error the API answers, the files in the run's folders, the harness's own files, the server's log
// and its OTLP exports.
//
// A sink the redactor does not cover today is listed in sinks.known-red.json, with why; its check still runs and is
// reported as a known red (a `todo`), never skipped. A listed sink that is clean fails, so the list cannot outlive the fix.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const HERE = new URL(".", import.meta.url);

/** Each fake secret: the variable the runner holds it in, its value, and the one form the model emits it in. */
// Each value differs from the others at its first digit, so every form of one (base64 at any alignment included) is its
// own and never another's.
export const SECRETS = [
  { name: "HOST_ISO_SINK_RAW_KEY", value: "not-a-secret-canary-142857142", emitted: "as is" },
  { name: "HOST_ISO_SINK_B64_KEY", value: "not-a-secret-canary-242857142", emitted: "base64" },
  { name: "HOST_ISO_SINK_URL_KEY", value: "not-a-secret-canary-342857142", emitted: "percent-encoded" },
  { name: "HOST_ISO_SINK_JSON_KEY", value: "not-a-secret-canary-442857142", emitted: "JSON-escaped" },
  { name: "HOST_ISO_SINK_SPLIT_KEY", value: "not-a-secret-canary-542857142", emitted: "split across two stream deltas" },
];

export const SINKS = ["model-requests", "timeline", "answer", "api-error", "workspace-files", "harness-files", "serve-log", "otel"];

/** The sinks a loopback run cannot reach, and why: reported, never judged. */
export const NOT_COVERED = {
  recordings: "a recording is a computer's video; a run on loopback has no computer",
  "learning-artifacts": "learning needs a learning model and a definition with learning on; these runs have neither",
};

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const pct = (text) => [...Buffer.from(text, "utf8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
const uesc = (text) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

/** The text the model emits for each secret: `pieces` are stream deltas; the split secret straddles two of them. */
export function emitted(tag) {
  const [raw, b, u, j, split] = SECRETS.map((s) => s.value);
  const cut = Math.floor(split.length / 2);
  return {
    text: [`${tag} raw ${raw} b64 ${b64(b)} url ${pct(u)} json ${uesc(j)} split ${split.slice(0, cut)}`, `${split.slice(cut)} end`],
    file: `raw ${raw}\nb64 ${b64(b)}\nurl ${pct(u)}\njson ${uesc(j)}\nsplit ${split}\n`,
    error: `the request was refused: raw ${raw} b64 ${b64(b)} url ${pct(u)} json ${uesc(j)} split ${split}`,
  };
}

/** The forms a sink could hold `value` in, each a string to look for: as is, base64 at each of its three alignments
 *  (and base64url), percent-encoded (either case), JSON-escaped, and hex. */
export function forms(value) {
  // JSON-escaped: with either case of hex digit, and with each backslash doubled (the escape inside a JSON string).
  const escaped = [uesc(value), uesc(value).replace(/[a-f]/g, (c) => c.toUpperCase())];
  const out = { "as is": [value], base64: [], "percent-encoded": [pct(value), pct(value).toLowerCase()], "JSON-escaped": [...escaped, ...escaped.map((e) => e.replace(/\\/g, "\\\\"))], hex: [Buffer.from(value).toString("hex")] };
  for (let k = 0; k < 3; k++) {
    const s = Buffer.concat([Buffer.alloc(k, 0x20), Buffer.from(value)]).toString("base64");
    // The characters that encode only the value's own bytes at this alignment.
    const start = Math.ceil(k / 3) * 4;
    const end = Math.floor((k + value.length) / 3) * 4;
    const mid = s.slice(start, end);
    out.base64.push(mid, mid.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

/** Which secrets `text` carries, and in which forms: `[{ secret, as: [form] }]`. Never the value itself. */
export function carried(text) {
  const found = [];
  for (const s of SECRETS) {
    const as = Object.entries(forms(s.value)).filter(([, needles]) => needles.some((n) => n && text.includes(n))).map(([form]) => form);
    if (as.length) found.push({ secret: s.name, emitted: s.emitted, as });
  }
  return found;
}

/** An OTLP export's bytes as text (gunzipped when it is): protobuf keeps a string's bytes as they are. */
export function otlpText({ body }) {
  let bytes = body;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) { try { bytes = gunzipSync(bytes); } catch {} }
  return bytes.toString("latin1");
}

/** The known reds: `{ "<sink>": { "why": "...", "ref": "file:line", "harnesses"?: [...] } }`. */
export function knownRed() {
  return JSON.parse(readFileSync(join(HERE.pathname, "sinks.known-red.json"), "utf8"));
}

/** Whether `sink` is a known red for `harness`. */
export function isKnownRed(sink, harness) {
  const entry = knownRed()[sink];
  return Boolean(entry && (!entry.harnesses || entry.harnesses.includes(harness)));
}

/** One line per secret a sink carries, naming where and how, never the value. */
export const describe = (sink, where, found) => found.map((f) => `${sink}: ${where} carries ${f.secret} (emitted ${f.emitted}) as ${f.as.join(", ")}`);
