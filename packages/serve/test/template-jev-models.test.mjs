// The Jev model each bundled workflow package's decision nodes are sent with. document-review-batch and
// certificate-check pin every Jev node to jev-1.14.0; every other package leaves the model to Jev's provider, whose
// TypeSafe default is jev-1.16.0 and whose OpenRouter default is ~typesafe/jev-latest. The model is read where it leaves
// the host: the request body Jev's provider sends (its `fetch` seam), and the faux System One's call log in a served run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { jevProvider } from "@parcha/agentrun-jev";
import fauxSystemOne from "@parcha/agentrun-decisions/testing/faux-system-one";
import { readPackages, TEMPLATES_DIR } from "../dist/templates.js";
import { scratch, serve, withEnv } from "./support.mjs";
import { FAUX_DECISIONS, fauxTable, runOf, standIn } from "./template-decision-support.mjs";

const PINNED = { "document-review-batch": "jev-1.14.0", "certificate-check": "jev-1.14.0" };
const TYPESAFE_DEFAULT = "jev-1.16.0";
const OPENROUTER_DEFAULT = "~typesafe/jev-latest";
// A 1x1 PNG: the bytes an image node's page would be.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

/** A workflow's decision nodes that Jev answers: judge, pick, sift and ask nodes, and routes that ask (no valuePath),
 *  naming Jev or no provider (Jev is the default). */
function jevNodes(workflow) {
  const found = [];
  (function visit(x) {
    if (Array.isArray(x)) return x.forEach(visit);
    if (!x || typeof x !== "object") return;
    const asks = ["judge", "pick", "sift", "ask"].includes(x.node) || (x.node === "route" && !("valuePath" in x));
    if (asks && (x.provider ?? "jev") === "jev") found.push(x);
    Object.values(x).forEach(visit);
  })(workflow.root);
  return found;
}

const packages = () => readPackages(TEMPLATES_DIR).filter((p) => p.workflow && jevNodes(p.workflow).length);

/** The request a node asks, reduced to what decides its model: the node's own `model`, and an image when it reads one. */
const requestOf = (node) => ({
  label: node.label, kind: node.node, state: node.images ? { page: "<page_1>" } : { note: "text" },
  questions: { q: { type: "noul", instructions: "Is the page clear?" } },
  ...(node.model !== undefined ? { model: node.model } : {}),
  ...(node.images ? { images: { "<page_1>": { bytes: PNG, mime: "image/png", ref: "inputs/page.png" } } } : {}),
});

/** The System One request a call sends: JSON, or the `request` part of the multipart form an image goes in. */
async function bodyOf(init) {
  const type = new Headers(init.headers).get("content-type") ?? "";
  if (init.body instanceof FormData || init.body instanceof Blob || type.startsWith("multipart/form-data")) {
    const form = init.body instanceof FormData ? init.body : await new Response(init.body, { headers: { "content-type": type } }).formData();
    const part = form.get("request");
    return JSON.parse(typeof part === "string" ? part : await part.text());
  }
  return JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
}

/** Jev's provider on `route` with a fetch that records each request body's model and answers as the faux System One. */
function recorded(route) {
  const sent = [];
  const fetch = async (url, init) => {
    const body = await bodyOf(init);
    sent.push(body.model);
    return fauxSystemOne(url, init);
  };
  return { sent, provider: jevProvider({ ...(route === "openrouter" ? { provider: "openrouter" } : {}), apiKey: standIn(), fetch }) };
}

const ask = (provider, node) => provider.decide(requestOf(node), { decisionId: `d-${node.label}`, signal: AbortSignal.timeout(10_000), deadlineMs: 10_000 });

test("each bundled package's Jev nodes go out on TypeSafe's route with jev-1.14.0 (batch review, certificate check) or the jev-1.16.0 default (the rest)", async () => {
  const seen = packages().map((p) => p.name).sort();
  assert.deepEqual(seen, ["certificate-check", "document-review-batch", "gambling-jury", "kyb-documents", "merchant-risk", "stream-router"]);
  for (const p of packages()) {
    for (const node of jevNodes(p.workflow)) {
      const { sent, provider } = recorded("typesafe");
      const answer = await ask(provider, node);
      assert.deepEqual(sent, [PINNED[p.name] ?? TYPESAFE_DEFAULT], `${p.name}/${node.label}: the model the request body carries`);
      assert.equal(answer.model, `${PINNED[p.name] ?? TYPESAFE_DEFAULT} (faux)`, `${p.name}/${node.label}: the served model`);
      assert.equal(node.model, PINNED[p.name], `${p.name}/${node.label}: the model the node names`);
    }
  }
});

test("on OpenRouter's route the pinned image nodes are refused unsent with or without their pin, and the unpinned nodes go out on ~typesafe/jev-latest", async () => {
  for (const p of packages()) {
    for (const node of jevNodes(p.workflow)) {
      const { sent, provider } = recorded("openrouter");
      if (node.images) {
        // OpenRouter takes no image from Jev's provider: the same refusal, before any request, for the pinned node and
        // for the node as it reads without its pin.
        for (const asked of [node, { ...node, model: undefined }]) {
          await assert.rejects(ask(provider, asked), (error) => error.name === "DecisionProviderError" && /TypeSafe's own API only/.test(error.message), `${p.name}/${node.label}`);
        }
        assert.deepEqual(sent, [], `${p.name}/${node.label}: nothing sent`);
      } else {
        assert.equal(PINNED[p.name], undefined, `${p.name}/${node.label}: a pinned node reads an image`);
        await ask(provider, node);
        assert.deepEqual(sent, [OPENROUTER_DEFAULT], `${p.name}/${node.label}: the model the request body carries`);
      }
    }
  }
});

test("served runs send the pin on the wire: batch review's and certificate check's first passes and second looks on jev-1.14.0, kyb-documents on jev-1.16.0, and no check refuses the pinned packages", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const calls = join(dir, "calls.jsonl");
  const fauxJev = fauxTable(dir, {
    // An unsure mark sends each page to its second look (the route's question is `branch`).
    "pin-batch.pdf": { doc_type: { choice: "certificate_of_incorporation", confidence: 0.95 }, looks_altered: 0.1, issuer_marks: 0.5, signed: 0.9, name_consistent: 0.9, date_not_future: 0.9, branch: { choice: "valid", confidence: 0.9 } },
    "pin-cert.pdf": { is_certificate: 0.95, looks_altered: 0.1, seal_present: 0.5, signature_present: 0.9, name_consistent: 0.9, date_not_future: 0.9, branch: { choice: "valid", confidence: 0.9 } },
  });
  // kyb-documents asks Parallel too: the dwf smoke's fake answers it, outside the System One call log.
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "0", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0", AGENTRUN_FAUX_SYSTEM_ONE_CALLS: calls }, ["OPENROUTER_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"]);
  const server = await serve(t, { fauxJev, fauxParallel: FAUX_DECISIONS });
  const logged = () => { try { return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); } catch { return []; } };
  const kyb = readPackages(TEMPLATES_DIR).find((p) => p.name === "kyb-documents").workflow;
  const cases = [
    ["document-review-batch", { documents: ["inputs/pin-batch.pdf"], as_of: "2026-10-30" }, "jev-1.14.0", true],
    ["certificate-check", { documents: ["inputs/pin-cert.pdf"], as_of: "2026-10-30" }, "jev-1.14.0", true],
    ["kyb-documents", kyb.schemas[kyb.input.schemaId].examples[0], TYPESAFE_DEFAULT, false],
  ];
  for (const [name, input, model, secondLook] of cases) {
    const applied = await server.api("POST", `/templates/${name}/apply`, { parameters: {} });
    assert.equal(applied.status, 201, `${name}: ${JSON.stringify(applied.body)}`);
    assert.deepEqual(applied.body.warnings ?? [], [], `${name}: no warning on apply`);
    const before = logged().length;
    const run = await runOf(server, applied.body.agent_id, input, dir, name);
    assert.equal(run.status, "completed", `${name}: ${JSON.stringify(run.error)}`);
    const mine = logged().slice(before);
    assert.ok(mine.length > 0, `${name}: Jev was asked`);
    assert.deepEqual([...new Set(mine.map((c) => c.model))], [model], `${name}: every request body's model`);
    if (secondLook) assert.ok(mine.some((c) => c.questions.includes("branch")) && mine.some((c) => !c.questions.includes("branch")), `${name}: both the first pass and the second look were sent`);
  }
});
