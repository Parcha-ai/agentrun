import { describe, expect, it } from "vitest";
import { capOf, createBody, DECISION, defaultOptOut, decisionProvider, defaultTools, editBody, harnessOptions, learningOn, reachesWeb, same, sandboxReason, offByOwnPick, saveError, shownTools, namedTools, toolOffers, toolsFor, WORKFLOW } from "./agentForm";
import { DECISION_STARTER } from "./decisionStarter";
import { WORKFLOW_STARTER } from "./workflowStarter";
import { shellToolsOf } from "./place";
import { ClientError } from "./client";
import agent from "../fixtures/agent.invoice-checker.json";
import workflow from "../fixtures/agent.support-triage.json";
import caps from "../fixtures/capabilities.json";
import invalid from "../fixtures/write.definition-invalid-harness.json";
import stale from "../fixtures/write.definition-put-stale.json";

const a = agent.body as never;
const w = workflow.body as never;

describe("editBody", () => {
  it("retains a template's agreement fields and explicit learning settings through unrelated edits", () => {
    for (const learning of [{ agree_on: ["next_step.action"], compile_after: 10 }, true, false] as const) {
      const saved = { ...agent.body, definition: { ...agent.body.definition, learning } } as never;
      expect(learningOn(learning)).toBe(learning !== false);
      const edited = editBody(saved, { instructions: "Keep the brief concise." }, "");
      expect(edited.definition.learning).toEqual(learning);
      expect(edited.unchanged).toBe(false);
    }
  });

  it("is the current definition with the edited fields, as the next revision, keeping every field the form does not show", () => {
    const body = editBody(a, { instructions: "Check it twice.", harness: "codex" }, "Twice");
    expect(body.definition).toEqual({ ...agent.body.definition, instructions: "Check it twice.", harness: "codex", version: agent.body.revisions + 1 });
    expect(body.note).toBe("Twice");
    expect(body).not.toHaveProperty("skills");
  });

  it("never changes the name, which the agent store keeps from the agent's creation; a changed description is sent as the next revision", () => {
    const body = editBody(a, { name: "Renamed", instructions: "Check it twice." }, "");
    expect(body.definition.name).toBe(agent.body.definition.name);
    expect(body.definition.description).toBe(agent.body.definition.description);
    const described = editBody(a, { name: "Renamed", description: "Checks invoices against the ledger." }, "");
    expect(described).toMatchObject({ unchanged: false, definition: { name: agent.body.definition.name, description: "Checks invoices against the ledger.", version: agent.body.revisions + 1 } });
    // Cleared, it is sent empty: an edit that left it out would keep it.
    expect(editBody(a, { description: "" }, "")).toMatchObject({ unchanged: false, definition: { description: "" } });
    // An agent with none, its field left blank, still has none: no change.
    const bare = editBody({ ...(agent.body as object), definition: { ...agent.body.definition, description: undefined } } as never, { description: "" }, "");
    expect(bare.definition).not.toHaveProperty("description");
    expect(bare.unchanged).toBe(true);
  });

  it("numbers a changed definition as the next revision, even when the current one is an earlier revision", () => {
    // serve: a new revision is number revisions + 1 (agents.ts, the commit's checkVersion).
    const earlier = { ...(agent.body as object), revisions: 3, definition: { ...agent.body.definition, version: 1 } } as never;
    expect(editBody(earlier, { instructions: "Again." }, "")).toMatchObject({ unchanged: false, definition: { version: 4 } });
  });

  it("says when nothing changed: the same definition makes no new revision, a note alone included", () => {
    // serve: a definition equal to the current revision makes none, and its version must be the current one.
    const same = editBody(a, { instructions: agent.body.definition.instructions }, "Only a note");
    expect(same.unchanged).toBe(true);
    expect(same.definition.version).toBe(agent.body.definition.version);
    expect(editBody(w, { instructions: "", tools: (workflow.body.definition as { tools: string[] }).tools }, "").unchanged).toBe(true);
  });

  it("is unchanged whatever the order of the definition's keys: the server's order and the form's differ", () => {
    const d = agent.body.definition as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(d).reverse());
    const same = editBody({ ...(agent.body as object), definition: reordered } as never, { instructions: d.instructions as string, tools: d.tools as string[] }, "");
    expect(same.unchanged).toBe(true);
    expect(same.definition.version).toBe(d.version);
  });

  it("sends no note when there is none", () => {
    expect(editBody(a, { name: "Invoice checker 2" }, "  ")).not.toHaveProperty("note");
  });

  it("sends a workflow no instructions, model or thinking: the server refuses them beside a workflow", () => {
    const body = editBody(w, { instructions: "", model: "faux/faux-1", thinking: "high", tools: [] }, "");
    expect(body.definition).not.toHaveProperty("instructions");
    expect(body.definition).not.toHaveProperty("model");
    expect(body.definition).not.toHaveProperty("thinking");
  });

  it("converts a workflow to agentic using the requested instructions, model and thinking, not the saved kind", () => {
    const result = editBody(w, { workflow: undefined, instructions: "Investigate the ticket.", model: "anthropic/example-model", thinking: "high" }, "Convert");
    expect(result.definition).toMatchObject({ instructions: "Investigate the ticket.", model: "anthropic/example-model", thinking: "high", version: workflow.body.revisions + 1 });
    expect(result.definition).not.toHaveProperty("workflow");
    expect(result.unchanged).toBe(false);
  });

  it("converts agentic to workflow by trimming agentic prompt fields from the requested workflow, keeping common settings", () => {
    const saved = { ...agent.body, definition: { ...agent.body.definition, thinking: "high", harness: "codex", computer: { kind: "desktop", provider: "e2b" } } } as never;
    const result = editBody(saved, { workflow: WORKFLOW_STARTER }, "Convert");
    expect(result.definition).toMatchObject({ workflow: WORKFLOW_STARTER, harness: "codex", computer: { kind: "desktop", provider: "e2b" }, tools: agent.body.definition.tools, version: agent.body.revisions + 1 });
    for (const key of ["instructions", "model", "thinking"]) expect(result.definition).not.toHaveProperty(key);
    expect(result.unchanged).toBe(false);
  });

  it("sends no empty model: empty means the server's default", () => {
    expect(editBody(a, { model: "" }, "").definition).not.toHaveProperty("model");
  });

  it("keeps a workflow's workflow and never gives it a thinking level", () => {
    const body = editBody(w, { description: "Triage, then reply.", thinking: "high" }, "");
    expect(body.definition.workflow).toEqual((workflow.body.definition as { workflow: unknown }).workflow);
    expect(body.definition).not.toHaveProperty("thinking");
  });
});

describe("createBody", () => {
  it("keeps the thinking level and model the form chose, and leaves an empty model out", () => {
    const body = createBody({ name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [], thinking: "high", model: "faux/faux-1" });
    expect(body.definition).toMatchObject({ thinking: "high", model: "faux/faux-1" });
    expect(createBody({ name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [], model: "" }).definition).not.toHaveProperty("model");
  });

  it("is a first revision with what the form names, and an empty skill set", () => {
    expect(createBody({ name: "Changelog checker", description: "", instructions: "Read the change.", harness: "pi", tools: ["read"] })).toEqual({
      definition: { version: 1, name: "Changelog checker", instructions: "Read the change.", harness: "pi", skills: [], tools: ["read"] },
    });
  });
});

describe("the agent's default spend cap per run (definition.max_cost_usd)", () => {
  const capped = { ...(agent.body as object), definition: { ...agent.body.definition, max_cost_usd: 2.5, some_future_field: { kept: true } } } as never;
  it("an edit keeps every field the form does not show: max_cost_usd and an unknown one", () => {
    const body = editBody(capped, { instructions: "Check it twice." }, "");
    expect(body.definition).toMatchObject({ max_cost_usd: 2.5, some_future_field: { kept: true }, instructions: "Check it twice." });
  });
  it("an edit sets a new cap, and a cleared one is sent as an explicit 0, never left out", () => {
    expect(editBody(capped, { max_cost_usd: 4 }, "").definition.max_cost_usd).toBe(4);
    const cleared = editBody(capped, { max_cost_usd: 0 }, "");
    expect([cleared.unchanged, cleared.definition.max_cost_usd, cleared.definition.some_future_field]).toEqual([false, 0, { kept: true }]);
  });
  it("a new agent's first revision carries the cap typed, none when empty, and a starter never one", () => {
    const f = { name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [] };
    expect(createBody({ ...f, max_cost_usd: 0.75 }).definition.max_cost_usd).toBe(0.75);
    expect(createBody(f).definition).not.toHaveProperty("max_cost_usd");
    expect(createBody({ ...f, harness: DECISION, decisionProvider: "jev", max_cost_usd: 0.75 }).definition).not.toHaveProperty("max_cost_usd");
  });
});

describe("the agent's computer (definition.computer)", () => {
  // The server keeps `place` as computer's view and writes both from either: the console writes computer, never place.
  const placed = { ...(agent.body as object), definition: { ...agent.body.definition, place: { mode: "sandbox", box: "docker" }, computer: { kind: "sandbox", provider: "docker" } } } as never;
  it("a new agent's first revision carries the computer picked, and no place", () => {
    const f = { name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [] };
    const body = createBody({ ...f, computer: { kind: "desktop", provider: "orgo" } }).definition;
    expect(body.computer).toEqual({ kind: "desktop", provider: "orgo" });
    expect(body).not.toHaveProperty("place");
  });
  it("a new agent's first revision never carries a place, whatever the form held: the computer is the setting", () => {
    const body = createBody({ name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [], place: { mode: "sandbox", box: "docker" } } as never).definition;
    expect(body).not.toHaveProperty("place");
  });
  it("a new agent with no computer picked sends none: the server gives it its default", () => {
    const body = createBody({ name: "A", description: "", instructions: "Do it.", harness: "pi", tools: [] }).definition;
    expect(body).not.toHaveProperty("computer");
    expect(body).not.toHaveProperty("place");
  });
  it("a starter (a workflow agent) never carries a computer", () => {
    expect(createBody({ name: "A", description: "", instructions: "", harness: DECISION, tools: [], decisionProvider: "jev", computer: { kind: "sandbox", provider: "docker" } }).definition).not.toHaveProperty("computer");
  });
  it("an edit that changes the computer sends the new one and drops the old place, which would say the old one", () => {
    const body = editBody(placed, { computer: { kind: "none" } }, "");
    expect(body.definition.computer).toEqual({ kind: "none" });
    expect(body.definition).not.toHaveProperty("place");
    expect(body.unchanged).toBe(false);
  });
  it("an edit that keeps the computer is unchanged, whatever place the read carried beside it", () => {
    expect(editBody(placed, { computer: { kind: "sandbox", provider: "docker" } }, "").unchanged).toBe(true);
  });
});

describe("capOf, the default cap field's text", () => {
  it("empty is none, a number (with or without a leading $) is that number, and a $ alone or text is refused", () => {
    expect(capOf("")).toEqual({ ok: true, value: undefined });
    expect(capOf("   ")).toEqual({ ok: true, value: undefined });
    expect(capOf("$2.50")).toEqual({ ok: true, value: 2.5 });
    expect(capOf(" 4 ")).toEqual({ ok: true, value: 4 });
    for (const text of ["$", " $ ", "ten"]) expect(capOf(text).ok, text).toBe(false);
  });
});

describe("harnessOptions", () => {
  it("offers pi, Claude and Codex in that order, each available or disabled with the server's reason", () => {
    expect(harnessOptions(caps.body.harnesses)).toEqual([
      { id: "pi", label: "Pi", available: true, reason: undefined },
      { id: "claude-agent", label: "Claude", available: false, reason: "claude-agent needs ANTHROPIC_API_KEY." },
      { id: "codex", label: "Codex", available: false, reason: "codex needs OPENAI_API_KEY, or a gateway in AGENT_MODEL_BASE_URL." },
    ]);
  });
  it("offers nothing the server does not list", () => {
    expect(harnessOptions([{ id: "pi", available: true }]).map((h) => h.id)).toEqual(["pi"]);
  });
  it("offers a harness the server adds (one entry of its table) after the built-in ones, by the label the server gives it, else its id", () => {
    const listed = [{ id: "acme", label: "Acme", available: false, reason: "Acme stands in here." }, { id: "pi", available: true }, { id: "zed", available: true }];
    expect(harnessOptions(listed)).toEqual([
      { id: "pi", label: "Pi", available: true, reason: undefined },
      { id: "acme", label: "Acme", available: false, reason: "Acme stands in here." },
      { id: "zed", label: "zed", available: true, reason: undefined },
    ]);
  });
  it.each(["workflow", "decision"])("keeps a harness the server adds with the id %s a harness, never a starter: one choice of it, and its create names it", (id) => {
    const options = harnessOptions([{ id: "pi", available: true }, { id, label: "Module", available: true }], { available: true });
    expect(options.filter((h) => h.id === id)).toEqual([{ id, label: "Module", available: true, reason: undefined }]);
    expect(new Set(options.map((h) => h.id)).size).toBe(options.length);
    expect(createBody({ name: "M", description: "", instructions: "Answer.", harness: id, tools: [] })).toEqual({ definition: { version: 1, name: "M", instructions: "Answer.", harness: id, skills: [], tools: [] } });
  });
  it("offers OpenCode last of the harnesses, when the server lists it", () => {
    const listed = [{ id: "opencode", available: false, reason: "opencode is not installed here" }, { id: "pi", available: true }, { id: "codex", available: true }];
    expect(harnessOptions(listed)).toEqual([
      { id: "pi", label: "Pi", available: true, reason: undefined },
      { id: "codex", label: "Codex", available: true, reason: undefined },
      { id: "opencode", label: "OpenCode", available: false, reason: "opencode is not installed here" },
    ]);
  });
});

describe("a decision agent", () => {
  it("is offered on create after the harnesses, as a choice and never a harness id: available when the server runs decision workflows, else disabled with why", () => {
    // No harness id can be the choice's value (the API's harness id pattern).
    expect(DECISION).not.toMatch(/^[a-z][a-z0-9-]{0,39}$/);
    expect(harnessOptions(caps.body.harnesses, { available: true }).map((h) => h.id)).toEqual(["pi", "claude-agent", "codex", DECISION, WORKFLOW]);
    expect(harnessOptions(caps.body.harnesses, { available: true }).find((h) => h.id === DECISION)).toEqual({ id: DECISION, label: "Decision", available: true, reason: undefined });
    const off = harnessOptions([{ id: "pi", available: true }], { available: false }).find((h) => h.id === DECISION)!;
    expect([off.id, off.available]).toEqual([DECISION, false]);
    expect(off.reason).toMatch(/decision workflows/);
    expect(harnessOptions(caps.body.harnesses).map((h) => h.id)).not.toContain(DECISION);
  });

  it("is created as a workflow revision from the starter decision workflow: no instructions, harness, thinking or model, and no tools", () => {
    const body = createBody({ name: "Gambling check", description: "Is a payment for gambling?", instructions: "Typed before the choice.", harness: DECISION, tools: ["read"], thinking: "high", model: "faux/faux-1" });
    expect(body).toEqual({ definition: { version: 1, name: "Gambling check", description: "Is a payment for gambling?", workflow: DECISION_STARTER, skills: [], tools: [] } });
    expect(body.definition.workflow).not.toBe(DECISION_STARTER);
    expect(createBody({ name: "D", description: "", instructions: "", harness: DECISION, tools: [] }).definition).not.toHaveProperty("description");
  });

  // Capabilities' workflows as serve lists them (server.ts: adapters, and decisions.providers from decisions.ts).
  const workflows = (available: Record<string, boolean>) => ({
    adapters: ["runNode", "runEffect", ...(Object.values(available).some(Boolean) ? ["runJudge"] : [])],
    decisions: { providers: ["jev", "parallel", "openrouter"].map((id) => (available[id] ? { id, available: true } : { id, available: false, reason: `no key for ${id}` })) },
  });

  it("names the server's decision provider: Jev first, then Parallel; none when the server runs no decision workflows a starter can use", () => {
    expect(decisionProvider(workflows({ jev: true, parallel: true, openrouter: true }))).toBe("jev");
    expect(decisionProvider(workflows({ parallel: true }))).toBe("parallel");
    expect(decisionProvider(workflows({}))).toBeUndefined();
    // OpenRouter needs a model on every node, and where its key is set Jev runs too: alone, it is no starter's provider.
    expect(decisionProvider(workflows({ openrouter: true }))).toBeUndefined();
    expect(decisionProvider({ adapters: ["runNode", "runEffect"] })).toBeUndefined();
    expect(decisionProvider({ adapters: ["runNode", "runJudge"] })).toBe("jev");
    expect(decisionProvider(undefined)).toBeUndefined();
  });

  it("on a server whose only decision provider is Parallel, the starter's judge names parallel, with the decision demos' longer timeout", () => {
    const provider = decisionProvider(workflows({ parallel: true }));
    const made = createBody({ name: "D", description: "", instructions: "", harness: DECISION, tools: [], decisionProvider: provider }).definition.workflow as typeof DECISION_STARTER;
    expect(made.root.steps[0]).toMatchObject({ node: "judge", provider: "parallel", timeoutMs: 120000 });
    expect({ ...made, root: { ...made.root, steps: [DECISION_STARTER.root.steps[0], ...made.root.steps.slice(1)] } }).toEqual(DECISION_STARTER);
    expect(createBody({ name: "D", description: "", instructions: "", harness: DECISION, tools: [], decisionProvider: "jev" }).definition.workflow).toEqual(DECISION_STARTER);
    expect(DECISION_STARTER.root.steps[0]).not.toHaveProperty("provider");
  });

  it("starts from a decision workflow with an example input: a typed question, then a person for an unclear or low-confidence answer", () => {
    const steps = DECISION_STARTER.root.steps.map((s) => s.node);
    expect(steps).toEqual(["judge", "escalate", "escalate", "escalate"]);
    expect(DECISION_STARTER.root.steps.slice(1).map((s) => (s as { when: { predicate: string } }).when.predicate)).toEqual(["field_equals", "not", "lt"]);
    expect(DECISION_STARTER.schemas.Input.examples).toHaveLength(1);
    expect(DECISION_STARTER.root.steps[0]).not.toHaveProperty("provider");
  });

  // The starter is the smallest workflow that decides: no code node, and no shell or executor call, which a server
  // refuses.
  it("has no code node anywhere, on any provider, and no shell or executor call", () => {
    const kinds = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(kinds);
      if (!node || typeof node !== "object") return [];
      const own = typeof (node as { node?: unknown }).node === "string" ? [(node as { node: string }).node] : [];
      return [...own, ...Object.values(node).flatMap(kinds)];
    };
    for (const provider of [undefined, "parallel"]) {
      const workflow = createBody({ name: "D", description: "", instructions: "", harness: DECISION, tools: [], decisionProvider: provider }).definition.workflow;
      const nodes = kinds((workflow as { root: unknown }).root);
      expect(nodes).toContain("judge");
      expect(nodes).not.toContain("code");
      expect(JSON.stringify(workflow)).not.toMatch(/"via":"(?:executor|shell)"/);
    }
  });
});

describe("a general workflow agent", () => {
  it("is offered on create after Decision, available on every server, a server with no decision provider included; never when editing", () => {
    expect(WORKFLOW).not.toMatch(/^[a-z][a-z0-9-]{0,39}$/);
    for (const available of [true, false]) {
      expect(harnessOptions(caps.body.harnesses, { available }).at(-1)).toEqual({ id: WORKFLOW, label: "Workflow", available: true, reason: undefined });
    }
    expect(harnessOptions(caps.body.harnesses).map((h) => h.id)).not.toContain(WORKFLOW);
  });

  it("is created as a workflow revision from the general starter: no instructions, harness, thinking, model or tools, and no decision provider", () => {
    const body = createBody({ name: "Next steps", description: "Says what to do next.", instructions: "Typed before the choice.", harness: WORKFLOW, tools: ["read"], thinking: "high", model: "faux/faux-1" });
    expect(body).toEqual({ definition: { version: 1, name: "Next steps", description: "Says what to do next.", workflow: WORKFLOW_STARTER, skills: [], tools: [] } });
    expect(body.definition.workflow).not.toBe(WORKFLOW_STARTER);
    expect(createBody({ name: "W", description: "", instructions: "", harness: WORKFLOW, tools: [], decisionProvider: "parallel" }).definition.workflow).toEqual(WORKFLOW_STARTER);
  });

  // A decision node needs a decision provider: the general starter has none, nor a code node, so any server runs it as
  // one agent step.
  it("has no code node and no decision node: one agent step in a chain, with an example input", () => {
    const kinds = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(kinds);
      if (!node || typeof node !== "object") return [];
      const own = typeof (node as { node?: unknown }).node === "string" ? [(node as { node: string }).node] : [];
      return [...own, ...Object.values(node).flatMap(kinds)];
    };
    const workflow = createBody({ name: "W", description: "", instructions: "", harness: WORKFLOW, tools: [] }).definition.workflow as typeof WORKFLOW_STARTER;
    expect(kinds(workflow.root)).toEqual(["chain", "agent"]);
    expect(JSON.stringify(workflow)).not.toMatch(/"node":"(?:code|judge|escalate)"|"via":"(?:executor|shell)"|"provider"/);
    expect(workflow.schemas.Input.examples).toHaveLength(1);
  });
});

describe("saveError", () => {
  const err = (rec: { status: number; body: { error: { code: string; message: string; fields?: unknown } } }) =>
    Object.assign(new ClientError(rec.status, rec.body.error.code, rec.body.error.message), { fields: rec.body.error.fields });
  it("reads a stale If-Match as a conflict: someone saved first", () => {
    expect(saveError(err(stale as never))).toMatchObject({ kind: "conflict" });
  });
  it("reads a 422 as the fields to fix, by field", () => {
    expect(saveError(err(invalid as never))).toEqual({ kind: "invalid", message: invalid.body.error.message, fields: { "definition.harness": "definition.harness is one of pi, claude-agent, codex" } });
  });
});

describe("same", () => {
  it("compares JSON by value whatever the order of its keys, nested objects included, and arrays in order", () => {
    expect(same({ a: 1, b: { c: 1, d: [1, 2] } }, { b: { d: [1, 2], c: 1 }, a: 1 })).toBe(true);
    expect(same({ a: 1, b: { c: 1 } }, { a: 1, b: { c: 2 } })).toBe(false);
    expect(same({ tools: ["read", "write"] }, { tools: ["write", "read"] })).toBe(false);
    expect(same({ a: 1, gone: undefined }, { a: 1 })).toBe(true);
  });
});

describe("tools by default (tools on, Miguel's rule), and whether the agent reaches the web", () => {
  const offers = toolOffers([
    { name: "read", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "write", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] }, { name: "edit", available: true, harnesses: ["pi", "claude-agent", "codex", "opencode"] },
    { name: "web_fetch", available: true, harnesses: ["pi"] }, { name: "ask_person", available: true, harnesses: ["pi"] }, { name: "browser", available: false, missing: ["BROWSERBASE_API_KEY"], harnesses: ["pi"] },
  ]);
  it("takes the server's tools as objects", () => {
    expect(offers.find((t) => t.name === "browser")).toEqual({ name: "browser", available: false, missing: ["BROWSERBASE_API_KEY"], harnesses: ["pi"] });
  });
  it("a new pi agent starts with every tool the server can run ticked, never one it can't", () => {
    expect(defaultTools("pi", offers, undefined, new Set())).toEqual(["read", "write", "edit", "web_fetch", "ask_person"]);
  });
  it("on Claude or Codex, only the tools that harness runs here: the server's own rule until it says per harness", () => {
    expect(defaultTools("claude-agent", offers, undefined, new Set())).toEqual(["read", "write", "edit"]);
    expect(defaultTools("codex", offers, undefined, new Set())).toEqual(["read", "write", "edit"]);
  });
  it("follows the server when it says which harnesses run each tool", () => {
    const said = toolOffers([{ name: "read", available: true, harnesses: ["pi", "codex"] }, { name: "web_fetch", available: true, harnesses: ["pi", "codex"] }, { name: "ask_person", available: true, harnesses: ["pi"] }]);
    expect(defaultTools("codex", said, undefined, new Set())).toEqual(["read", "web_fetch"]);
  });
  it("reaches the web with web_fetch or web_search, and with neither does not", () => {
    for (const web of ["web_fetch", "web_search"]) expect(reachesWeb(["read", web]), web).toBe(true);
    expect(reachesWeb(["read", "write", "ask_person"])).toBe(false);
    expect(reachesWeb([])).toBe(false);
  });
  it("keeps what each tool does, as the server says it", () => {
    expect(toolOffers([{ name: "web_fetch", available: true, summary: "Read one public web page.", harnesses: ["pi"] }])).toEqual([{ name: "web_fetch", available: true, summary: "Read one public web page.", harnesses: ["pi"] }]);
  });
});

describe("a runner-only tool by default (the browser: on by default wherever the server marks the place able to run it)", () => {
  // The server's rule, read from capabilities' runner_only; never a name list of the console's own. It flips when a sandbox
  // place takes the browser: the server stops marking it runner_only and a sandbox agent starts with it ticked.
  const offers = toolOffers([
    { name: "read", available: true, harnesses: ["pi", "codex"] },
    { name: "browser", available: true, runner_only: true, harnesses: ["pi", "codex"] },
    { name: "shot", available: true, runner_only: true, harnesses: ["pi"] },
  ]);
  it("ticks it for a new agent on the runner", () => {
    expect(defaultTools("pi", offers, { mode: "runner" }, new Set())).toEqual(["read", "browser", "shot"]);
    expect(defaultTools("pi", offers, undefined, new Set())).toEqual(["read", "browser", "shot"]);
  });
  it("leaves it unticked in a sandbox place, by the server's runner_only mark and not by its name", () => {
    expect(defaultTools("pi", offers, { mode: "sandbox", box: "daytona" }, new Set())).toEqual(["read"]);
    const unmarked = toolOffers([{ name: "read", available: true, harnesses: ["pi"] }, { name: "browser", available: true, harnesses: ["pi"] }]);
    expect(defaultTools("pi", unmarked, { mode: "sandbox", box: "daytona" }, new Set())).toEqual(["read", "browser"]);
  });
});

describe("toolOffers, a tool object that doesn't say whether it's available", () => {
  it("reads it as available: only an explicit false makes a tool unavailable", () => {
    // No `harnesses` served: no harness runs it here.
    expect(toolOffers([{ name: "read" }])).toEqual([{ name: "read", available: true, harnesses: [] }]);
    expect(toolOffers([{ name: "read", available: false, harnesses: ["pi", "claude-agent", "codex", "opencode"] }])).toEqual([{ name: "read", available: false, harnesses: ["pi", "claude-agent", "codex", "opencode"] }]);
  });
});

describe("the recorded capabilities", () => {
  it("name as a workflow's node tools exactly the tools a model node may name, as the server derives the one from the other", () => {
    const body = caps.body as unknown as { tools: { name: string; nodes?: boolean }[]; workflows: { node_tools: string[] } };
    expect(body.workflows.node_tools).toEqual(body.tools.filter((tool) => tool.nodes).map((tool) => tool.name));
  });
});

describe("call-only tools", () => {
  const offers = toolOffers([
    { name: "read", nodes: true, available: true, harnesses: ["pi", "codex"] },
    { name: "pdf_pages", nodes: false, call_only: true, available: true, harnesses: ["pi"] },
  ]);
  it("keeps what capabilities say of a tool: call_only and nodes", () => {
    expect(offers[1]).toEqual({ name: "pdf_pages", available: true, harnesses: ["pi"], call_only: true, nodes: false });
  });
  it("no harness runs one, so no agent starts with one ticked", () => {
    expect(toolsFor("pi", offers).map((t) => t.name)).toEqual(["read"]);
    expect(defaultTools("pi", offers, undefined, new Set())).toEqual(["read"]);
  });
});

describe("sandbox-only tools", () => {
  const offers = toolOffers([
    { name: "read", nodes: true, available: true, harnesses: ["pi", "codex"] },
    { name: "bash", nodes: false, sandbox_only: true, available: true, harnesses: ["pi", "codex"] },
  ]);
  it("keeps what capabilities say of a tool: sandbox_only", () => {
    expect(offers[1]).toEqual({ name: "bash", available: true, harnesses: ["pi", "codex"], sandbox_only: true, nodes: false });
  });
  it("lists one for an agent to name, and starts no new agent with it ticked: a new agent's place is the runner", () => {
    expect(toolsFor("codex", offers).map((t) => t.name)).toEqual(["read", "bash"]);
    expect(defaultTools("pi", offers, undefined, new Set())).toEqual(["read"]);
  });
  it("can be ticked only on an agent whose place is a sandbox: a new agent, or a runner one, says why not", () => {
    for (const place of [undefined, { mode: "runner" }]) expect(sandboxReason(offers[1], place, new Set())).toMatch(/^Sandbox-only: it runs in a box/);
    expect(sandboxReason(offers[1], { mode: "sandbox", box: "docker" }, new Set())).toBeUndefined();
    expect(sandboxReason(offers[0], undefined, new Set())).toBeUndefined();
  });
  it("where the agent's run shell on the runner runs bash (a served shell \"local\": Archil's exec in Mode 2), bash can be ticked on the runner", () => {
    const mode2 = shellToolsOf("local");
    expect(sandboxReason(offers[1], { mode: "runner" }, mode2)).toBeUndefined();
    expect(sandboxReason({ name: "bash_background", available: true, sandbox_only: true, harnesses: ["pi"] }, { mode: "runner" }, mode2)).toMatch(/^Sandbox-only: it runs in a box/);
  });
});

// Where an agent runs (its computer: "the agent's computer" above), and a tool's reason from the server is kept.
describe("places in the definition", () => {
  it("toolOffers keeps a tool's reason, for a tool the server can't run with nothing missing", () => {
    expect(toolOffers([{ name: "bash", available: false, sandbox_only: true, reason: "fixture: no box", harnesses: ["pi"] }])).toEqual([{ name: "bash", available: false, sandbox_only: true, reason: "fixture: no box", harnesses: ["pi"] }]);
  });
});

describe("toolOffers, a host tool over the run's own tools (capabilities' `meta`)", () => {
  it("is no grant: tools_search, tools_call and codemode are not offered to an agent, Settings → Tools sets them", () => {
    const offered = toolOffers([
      { name: "read", available: true, harnesses: ["pi"] },
      { name: "tools_search", available: true, meta: true, harnesses: ["pi"] },
      { name: "codemode", available: true, meta: true, harnesses: ["pi"] },
    ]);
    expect(offered.map((t) => t.name)).toEqual(["read"]);
  });
});

describe("a web tool on by default whose server pick can't run, on an agent that picks a provider of its own", () => {
  // The server picks Parallel with no key, so capabilities mark web_search unavailable; the agent's own keyless pick
  // still runs it, and its runs get it by default (default-tools.ts), so the list shows it ticked, to untick as a deny.
  const offers = toolOffers([
    { name: "read", available: true, harnesses: ["pi"] },
    { name: "web_search", available: false, by_default: true, harnesses: ["pi"] },
  ]);
  const choices = [{ name: "web_search", providers: ["auto", "firecrawl-keyless", "parallel"], provider: "parallel", default_provider: "auto", resolves: {}, available: false, reason: "no Parallel key" }];
  it("is ticked on the agent's own pick, and not on the server's", () => {
    expect(shownTools(["read"], { web_search: { provider: "firecrawl-keyless" } }, offers, "pi", choices)).toEqual(["read", "web_search"]);
    expect(shownTools(["read"], { web_search: { provider: "parallel" } }, offers, "pi", choices)).toEqual(["read"]);
    expect(shownTools(["read"], {}, offers, "pi", choices)).toEqual(["read"]);
  });
  it("is not ticked where the server's pick is a ceiling over the agent's, or where the agent's pick is off", () => {
    for (const provider of ["off", "native"]) {
      const ceiling = [{ ...choices[0], provider }];
      expect(shownTools(["read"], { web_search: { provider: "firecrawl-keyless" } }, offers, "pi", ceiling)).toEqual(["read"]);
    }
    expect(shownTools(["read"], { web_search: { provider: "off" } }, offers, "pi", choices)).toEqual(["read"]);
    const fetches = toolOffers([{ name: "web_fetch", available: false, by_default: true, harnesses: ["pi"] }]);
    const kernel = [{ name: "web_fetch", providers: ["auto", "firecrawl-keyless", "kernel"], provider: "kernel", default_provider: "auto", resolves: {}, available: false }];
    expect(shownTools([], { web_fetch: { provider: "firecrawl-keyless" } }, fetches, "pi", kernel)).toEqual([]);
    expect(shownTools([], { web_fetch: { provider: "firecrawl-keyless" } }, fetches, "pi", [{ ...kernel[0], provider: "parallel" }])).toEqual(["web_fetch"]);
  });
  it("a deny still keeps it unticked", () => {
    expect(shownTools(["read"], { web_search: { provider: "firecrawl-keyless", permission: "deny" } }, offers, "pi", choices)).toEqual(["read"]);
  });
  it("is not ticked where the agent's own pick is off, even where the server's pick runs it", () => {
    const runs = toolOffers([
      { name: "read", available: true, harnesses: ["pi"] },
      { name: "web_search", available: true, by_default: true, harnesses: ["pi"] },
    ]);
    const auto = [{ ...choices[0], provider: "auto", available: true, reason: undefined }];
    expect(shownTools(["read"], { web_search: { provider: "off" } }, runs, "pi", auto)).toEqual(["read"]);
    expect(shownTools(["read"], {}, runs, "pi", auto)).toEqual(["read", "web_search"]);
    expect(shownTools(["read"], { web_search: { provider: "off" } }, runs, "pi", [{ ...auto[0], provider: "native" }])).toEqual(["read"]);
  });
  it("an agent moved from a source ticks only what it names: its runs get no default, and ticking one names it", () => {
    const runs = toolOffers([
      { name: "read", available: true, harnesses: ["pi"] },
      { name: "web_search", available: true, by_default: true, harnesses: ["pi"] },
      { name: "web_fetch", available: true, by_default: true, harnesses: ["pi"] },
    ]);
    const auto = [{ ...choices[0], provider: "auto", available: true, reason: undefined }];
    expect(shownTools(["read"], {}, runs, "pi", auto)).toEqual(["read", "web_search", "web_fetch"]);
    expect(shownTools(["read"], {}, runs, "pi", auto, { moved: true })).toEqual(["read"]);
    // A tool its source has is one its move named: still ticked.
    expect(shownTools(["read", "web_search"], {}, runs, "pi", auto, { moved: true })).toEqual(["read", "web_search"]);
    // Ticking web_fetch (not ticked before) saves it named, so the moved agent's runs get it.
    expect(namedTools(["read"], ["read"], ["read", "web_fetch"], runs)).toEqual(["read", "web_fetch"]);
  });
  it("unticked by the agent's own off alone, it can be ticked back: ticking it clears the off, and only the off", () => {
    const runs = toolOffers([{ name: "web_search", available: true, by_default: true, harnesses: ["pi"] }])[0]!;
    const auto = [{ ...choices[0], provider: "auto", available: true, reason: undefined }];
    expect(offByOwnPick(runs, auto, { web_search: { provider: "off" } })).toBe(true);
    expect(offByOwnPick(runs, auto, {})).toBe(false);
    // An off on a tool that would not run here anyway is no pick to undo: the card says why it can't run.
    const keyless = toolOffers([{ name: "web_search", available: false, by_default: true, harnesses: ["pi"] }])[0]!;
    expect(offByOwnPick(keyless, choices, { web_search: { provider: "off" } })).toBe(false);
    expect(defaultOptOut(["read"], ["read", "web_search"], { web_search: { provider: "off", permission: "ask" } }, offers)).toEqual({ web_search: { permission: "ask" } });
    expect(defaultOptOut(["read"], ["read", "web_search"], { web_search: { provider: "off" } }, offers)).toEqual({});
  });
  it("unticking it saves a deny beside the agent's pick", () => {
    expect(defaultOptOut(["read", "web_search"], ["read"], { web_search: { provider: "firecrawl-keyless" } }, offers)).toEqual({ web_search: { provider: "firecrawl-keyless", permission: "deny" } });
  });
});

describe("taking away a tool on by default (the browser): its next run would get it again, so unticking it saves a deny", () => {
  const offers = toolOffers([
    { name: "read", available: true, harnesses: ["pi"] },
    { name: "browser", available: true, runner_only: true, by_default: true, harnesses: ["pi"] },
  ]);
  it("keeps capabilities' by_default", () => {
    expect(offers[1]).toEqual({ name: "browser", available: true, runner_only: true, by_default: true, harnesses: ["pi"] });
  });
  it("unticking it denies it, keeping its other settings", () => {
    expect(defaultOptOut(["read", "browser"], ["read"], {}, offers)).toEqual({ browser: { permission: "deny" } });
    expect(defaultOptOut(["read", "browser"], ["read"], { browser: { provider: "kernel" } }, offers)).toEqual({ browser: { provider: "kernel", permission: "deny" } });
  });
  it("ticking it again clears the deny, and only the deny", () => {
    expect(defaultOptOut(["read"], ["read", "browser"], { browser: { permission: "deny" } }, offers)).toEqual({});
    expect(defaultOptOut(["read"], ["read", "browser"], { browser: { permission: "deny", provider: "kernel" }, web_fetch: { permission: "ask" } }, offers)).toEqual({ browser: { provider: "kernel" }, web_fetch: { permission: "ask" } });
  });
  it("a tool not on by default, or no move of the default one, leaves the settings as they are", () => {
    const settings = { web_fetch: { permission: "ask" as const } };
    expect(defaultOptOut(["read", "browser"], ["browser"], settings, offers)).toBe(settings);
    expect(defaultOptOut(["read", "browser"], ["read", "browser"], settings, offers)).toBe(settings);
  });
});
