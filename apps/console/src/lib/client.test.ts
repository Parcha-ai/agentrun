import { describe, expect, it, vi } from "vitest";
import { ClientError, allPages, createClient, follow, newestRuns } from "./client";
import type { TimelinePage } from "./v2";
import page412 from "../fixtures/error.definition-stale-etag.json";
import running from "../fixtures/run.working.working.1.timeline.json";
import invalid from "../fixtures/write.definition-invalid-harness.json";
import { saveError } from "./agentForm";

type Call = { url: string; init?: RequestInit };
function fakeFetch(answers: (call: Call) => Response) {
  const calls: Call[] = [];
  const fn = (async (url: string, init?: RequestInit) => { const c = { url: String(url), init }; calls.push(c); return answers(c); }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createClient", () => {
  it("throws the server's typed error, with its status, for a refused request", async () => {
    const { fn } = fakeFetch(() => json(412, page412.body));
    const v2 = createClient({ fetch: fn });
    const err = await v2.getRun("r1").catch((e) => e);
    expect(err).toBeInstanceOf(ClientError);
    expect(err).toMatchObject({ status: 412, code: "precondition_failed" });
    expect(err.message).toContain("If-Match");
  });

  it("sends a message as same-origin JSON with an Idempotency-Key, the same key on a retry of the same send", async () => {
    const { fn, calls } = fakeFetch(() => json(202, { mode: "answer", message_id: "m1" }));
    const v2 = createClient({ fetch: fn });
    await v2.sendMessage("r1", "EUR", "k-1");
    await v2.sendMessage("r1", "EUR", "k-1");
    const [a, b] = calls;
    expect(a.url).toBe("/v2/runs/r1/messages");
    expect(a.init?.method).toBe("POST");
    expect(new Headers(a.init?.headers).get("idempotency-key")).toBe("k-1");
    expect(new Headers(b.init?.headers).get("idempotency-key")).toBe("k-1");
    expect(new Headers(a.init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(a.init?.body))).toEqual({ content: "EUR" });
    expect(a.init?.credentials).toBe("same-origin");
  });

  it("asks a read again, quietly, when the server has too many of them under way, and sends a message once", async () => {
    vi.useFakeTimers();
    try {
      const busy = { error: { code: "rate_limited", message: "this caller has as many reads under way as it takes", retryable: true, retry_after_ms: 1000 } };
      let asked = 0;
      const read = createClient({ fetch: (async () => json(++asked < 3 ? 429 : 200, asked < 3 ? busy : { run_id: "r1" })) as typeof fetch }).getRun("r1");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(read).resolves.toMatchObject({ run_id: "r1" });
      expect(asked).toBe(3);
      const refused = createClient({ fetch: (async () => json(429, busy)) as typeof fetch }).getRun("r1").catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await refused, "a server that stays busy is said").toMatchObject({ status: 429 });
      let sent = 0;
      const wrote = await createClient({ fetch: (async () => (sent++, json(429, busy))) as typeof fetch }).sendMessage("r1", "x", "k").catch((e) => e);
      expect([wrote.status, sent]).toEqual([429, 1]);
    } finally { vi.useRealTimers(); }
  });

  it("names the question an answer is for by when it was asked", async () => {
    const { fn, calls } = fakeFetch(() => json(202, { mode: "answer", message_id: "m1" }));
    await createClient({ fetch: fn }).sendMessage("r1", "EUR", "k-1", "2026-11-18T10:37:00Z");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ content: "EUR", question_asked_at: "2026-11-18T10:37:00Z" });
  });

  it("sends a tool key's PUT and its bodiless DELETE as same-origin JSON, so the server takes the session cookie", async () => {
    const { fn, calls } = fakeFetch(() => new Response(null, { status: 204 }));
    const v2 = createClient({ fetch: fn });
    const fake = "not-a-real-key-0123";
    await v2.saveToolKey("monid", { MONID_API_KEY: fake });
    await v2.removeToolKey("monid");
    await v2.listToolKeys();
    const [put, del, get] = calls;
    expect([put.init?.method, put.url, JSON.parse(String(put.init?.body))]).toEqual(["PUT", "/v2/settings/tool-keys/monid", { values: { MONID_API_KEY: fake } }]);
    expect([del.init?.method, del.url, del.init?.body]).toEqual(["DELETE", "/v2/settings/tool-keys/monid", undefined]);
    for (const write of [put, del]) {
      expect(new Headers(write.init?.headers).get("content-type")).toBe("application/json");
      expect(write.init?.credentials).toBe("same-origin");
    }
    expect(new Headers(get.init?.headers).get("content-type")).toBeNull();
  });

  it("rotates a trigger's secret with no body at all: the route refuses any, `{}` too; the JSON type stays, as every cookie write needs", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { signing_secret: "whsec_fake", secret: { name: "trigger:t 1", set: true, source: "console", changed_at: null } }));
    const v2 = createClient({ fetch: fn });
    await v2.rotateTriggerSecret("t 1");
    const [rotate] = calls;
    expect([rotate.init?.method, rotate.url]).toEqual(["POST", "/v2/triggers/t%201/secret"]);
    expect(rotate.init?.body).toBeUndefined();
    expect(new Headers(rotate.init?.headers).get("content-type")).toBe("application/json");
    expect(rotate.init?.credentials).toBe("same-origin");
  });

  it("gives a stream trigger Stream's own secret with PUT, as the body's secret, and reads back its metadata alone", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { secret: { name: "trigger:t 1", set: true, source: "console", changed_at: null } }));
    const v2 = createClient({ fetch: fn });
    const answer = await v2.setTriggerSecret("t 1", "CANARY-swh-given");
    const [given] = calls;
    expect([given.init?.method, given.url, given.init?.body]).toEqual(["PUT", "/v2/triggers/t%201/secret", JSON.stringify({ secret: "CANARY-swh-given" })]);
    expect("signing_secret" in answer).toBe(false);
  });

  it("rotates the webhook's secret with no body at all: the route refuses any, `{}` too", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { configured: true, url: "https://hooks.example.test/…erun", signing: "sealed", secret: { name: "webhook:outbound", set: true, source: "console", changed_at: null }, disabled: null, updated_at: "2026-11-03T12:00:00.000Z", signing_secret: "whsec_fake" }));
    const v2 = createClient({ fetch: fn });
    await v2.rotateWebhookSecret();
    const [rotate] = calls;
    expect([rotate.init?.method, rotate.url]).toEqual(["POST", "/v2/settings/webhook/secret"]);
    expect(rotate.init?.body).toBeUndefined();
    expect(new Headers(rotate.init?.headers).get("content-type")).toBe("application/json");
  });

  it("asks the timeline from its cursor and long-polls", async () => {
    const { fn, calls } = fakeFetch(() => json(200, running.body));
    const v2 = createClient({ fetch: fn });
    await v2.getTimeline("r 1", { after: 1793221732286025, waitMs: 25000 });
    expect(calls[0].url).toBe("/v2/runs/r%201/timeline?after=1793221732286025&wait_ms=25000");
  });
});

describe("raiseCap", () => {
  it("raises a run's spend cap with PATCH /v2/runs/{id} and only max_cost_usd, as same-origin JSON, and answers what the server says", async () => {
    const answer = { run_id: "r 1", max_cost_usd: 1.03, resumed: true, message_id: "m1", status: "input_required", state: "waiting" };
    const { fn, calls } = fakeFetch(() => json(200, answer));
    const v2 = createClient({ fetch: fn });
    expect(await v2.raiseCap("r 1", 1.03)).toEqual(answer);
    expect([calls[0].init?.method, calls[0].url, JSON.parse(String(calls[0].init?.body))]).toEqual(["PATCH", "/v2/runs/r%201", { max_cost_usd: 1.03 }]);
    expect(new Headers(calls[0].init?.headers).get("content-type")).toBe("application/json");
    expect(calls[0].init?.credentials).toBe("same-origin");
  });

  it("names the message the run's read gives as after_message_id", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { run_id: "r1" }));
    await createClient({ fetch: fn }).raiseCap("r1", 3, "msg-2");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ max_cost_usd: 3, after_message_id: "msg-2" });
  });
});

describe("follow", () => {
  it("with no onRows, follows a run's status alone: each page to onPage, the cursor kept, no rows merged or held", async () => {
    const first = running.body as unknown as TimelinePage;
    const done: TimelinePage = { ...first, reset: false, rows: [], unchanged: true, final: true, status: "completed", state: "idle", next_after: first.next_after + 1 };
    const pages = [first, done];
    const { fn, calls } = fakeFetch(() => json(200, pages.shift()));
    const statuses: string[] = [];
    const out = await follow(createClient({ fetch: fn }), "r1", { onPage: (p) => statuses.push(p.status), waitMs: 1, minDelayMs: 0 });
    expect(calls.map((c) => new URL(c.url, "http://x").searchParams.get("after"))).toEqual([null, String(first.next_after)]);
    expect(statuses).toEqual([first.status, "completed"]);
    expect(out.status).toBe("completed");
  });

  it("applies each page from the previous cursor until the server says final, and never duplicates a row", async () => {
    const first = running.body as unknown as TimelinePage;
    const again: TimelinePage = { ...first, reset: false, rows: first.rows.slice(-1), final: false, next_after: first.next_after + 1 };
    const done: TimelinePage = { ...first, reset: false, rows: [], unchanged: true, final: true, status: "completed", state: "idle", next_after: first.next_after + 2 };
    const pages = [first, again, done];
    const { fn, calls } = fakeFetch(() => json(200, pages.shift()));
    const seen: number[] = [];
    const out = await follow(createClient({ fetch: fn }), "r1", { onRows: (rows) => seen.push(rows.length), waitMs: 1, minDelayMs: 0 });
    expect(calls.map((c) => new URL(c.url, "http://x").searchParams.get("after"))).toEqual([null, String(first.next_after), String(first.next_after + 1)]);
    expect(seen.at(-1)).toBe(first.rows.length);
    expect(out.status).toBe("completed");
  });

  it("stops when aborted", async () => {
    const page = running.body as unknown as TimelinePage;
    const { fn, calls } = fakeFetch(() => json(200, { ...page, final: false }));
    const ctl = new AbortController();
    const run = follow(createClient({ fetch: fn }), "r1", { onRows: () => { if (calls.length >= 2) ctl.abort(); }, signal: ctl.signal, waitMs: 1, minDelayMs: 0 });
    await run;
    expect(calls.length).toBe(2);
  });
});

describe("agents", () => {
  it("reads an agent with its ETag, and saves an edit with If-Match, getting the next ETag back", async () => {
    const { fn, calls } = fakeFetch((c) => new Response(JSON.stringify({ agent_id: "a1", revisions: c.init?.method === "PUT" ? 2 : 1 }), {
      status: 200, headers: { "content-type": "application/json", etag: c.init?.method === "PUT" ? '"rev-2"' : '"rev-1"' },
    }));
    const v2 = createClient({ fetch: fn });
    const got = await v2.getAgent("a1");
    expect(got.etag).toBe('"rev-1"');
    const saved = await v2.updateDefinition("a1", { definition: { version: 2 } }, got.etag);
    expect(new Headers(calls[1].init?.headers).get("if-match")).toBe('"rev-1"');
    expect(calls[1].url).toBe("/v2/agents/a1/definition");
    expect(saved).toMatchObject({ etag: '"rev-2"', agent: { revisions: 2 } });
  });

  it("archives and unarchives a run through its routes, as same-origin JSON with the empty body a cookie write needs", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { run_id: "r 1", archived_at: null }));
    const v2 = createClient({ fetch: fn });
    await v2.archiveRun("r 1");
    await v2.unarchiveRun("r 1");
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual(["POST /v2/runs/r%201/archive", "POST /v2/runs/r%201/unarchive"]);
    for (const c of calls) {
      expect(new Headers(c.init?.headers).get("content-type")).toBe("application/json");
      expect(c.init?.body).toBe("{}");
      expect(c.init?.credentials).toBe("same-origin");
    }
  });

  it("retires a draft's README.md through its file's retire route, slashes percent-encoded, under If-Match", async () => {
    const { fn, calls } = fakeFetch(() => new Response("---\nname: check-refunds\nstatus: retired\n---\n", { status: 200, headers: { "content-type": "text/markdown", etag: '"readme-v2"' } }));
    const v2 = createClient({ fetch: fn });
    const done = await v2.retireWorkflow("refunds", "workflows/check-refunds/README.md", '"readme-v1"');
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual(["POST /v2/agents/refunds/learning/files/workflows%2Fcheck-refunds%2FREADME.md/retire"]);
    expect(new Headers(calls[0].init?.headers).get("if-match")).toBe('"readme-v1"');
    expect(calls[0].init?.credentials).toBe("same-origin");
    expect(done).toEqual({ text: "---\nname: check-refunds\nstatus: retired\n---\n", etag: '"readme-v2"' });
  });

  it("reads corrections.md whole and writes it back whole as same-origin JSON under If-Match", async () => {
    const file = { text: "# Learned\n- Keep it short.\n", etag: '"c1"', cap_bytes: 8192 };
    const { fn, calls } = fakeFetch((c) => (c.init?.method === "PUT" ? json(200, { ...file, text: "# Learned\n- Keep it to three lines.\n", etag: '"c2"' }) : new Response(JSON.stringify(file), { status: 200, headers: { "content-type": "application/json", etag: '"c1"' } })));
    const v2 = createClient({ fetch: fn });
    expect(await v2.corrections("my agent")).toEqual(file);
    const saved = await v2.writeCorrections("my agent", "# Learned\n- Keep it to three lines.\n", '"c1"');
    expect(saved).toMatchObject({ etag: '"c2"', cap_bytes: 8192 });
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual(["GET /v2/agents/my%20agent/learning/corrections", "PUT /v2/agents/my%20agent/learning/corrections"]);
    expect(new Headers(calls[1].init?.headers).get("if-match")).toBe('"c1"');
    expect(new Headers(calls[1].init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ text: "# Learned\n- Keep it to three lines.\n" });
    expect(calls[1].init?.credentials).toBe("same-origin");
  });

  it("lists runs in one state, or the archived ones, with the server's list parameters", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { runs: [], next_cursor: null }));
    const v2 = createClient({ fetch: fn });
    await v2.listRuns(10);
    await v2.listRuns(50, null, { status: "failed" });
    await v2.listRuns(50, "c2", { archived: true });
    await v2.listAgentRuns("x", 50, null, { status: "input_required", archived: true });
    await v2.listRuns(50, null, { archived: false });
    await v2.listRuns(50, null, { source: "claude-code", status: "failed" });
    await v2.listRuns(50, null, { from: "2026-11-01T00:00:00.000Z", to: "2026-11-02T00:00:00.000Z", model: "openai/gpt-5" });
    expect(calls.map((c) => c.url)).toEqual([
      "/v2/runs?limit=10",
      "/v2/runs?limit=50&status=failed",
      "/v2/runs?limit=50&cursor=c2&archived=true",
      "/v2/agents/x/runs?limit=50&status=input_required&archived=true",
      "/v2/runs?limit=50",
      "/v2/runs?limit=50&status=failed&source=claude-code",
      "/v2/runs?limit=50&from=2026-11-01T00%3A00%3A00.000Z&to=2026-11-02T00%3A00%3A00.000Z&model=openai%2Fgpt-5",
    ]);
  });

  it("keeps a create's warnings for the next read of that revision of the agent, and an edit's come on its answer", async () => {
    const warnings = [{ field: "definition.model", reason: "not_set_up_here", message: "No key for openai." }];
    const made = { agent_id: "a1", kind: "agentic", revision: "rev-1", revisions: 1, archived_at: null, definition: { version: 1, name: "a1", skills: [], tools: [] } };
    let current = made.revision;
    const { fn } = fakeFetch((c) => {
      if (c.init?.method === "POST") return json(201, { ...made, warnings });
      if (c.init?.method === "PUT") return json(200, { ...made, revision: (current = "rev-2"), warnings: [] });
      return json(200, { ...made, revision: current });
    });
    const v2 = createClient({ fetch: fn });
    expect((await v2.createAgent({ definition: made.definition })).warnings).toEqual(warnings);
    expect((await v2.getAgent("a1")).agent.warnings, "the page that opens after the create").toEqual(warnings);
    expect((await v2.getAgent("a1")).agent.warnings, "still that revision").toEqual(warnings);
    expect((await v2.updateDefinition("a1", { definition: { version: 2 } }, "rev-1")).agent.warnings).toEqual([]);
    expect((await v2.getAgent("a1")).agent.warnings, "another revision has its own").toBeUndefined();
  });

  it("drops a create's warnings once the agent is saved again or another revision is made current: back on the first revision, none", async () => {
    const warnings = [{ field: "definition.model", reason: "not_set_up_here", message: "No key for openai." }];
    const made = { agent_id: "a1", kind: "agentic", revision: "rev-1", revisions: 1, archived_at: null, definition: { version: 1, name: "a1", skills: [], tools: [] } };
    for (const later of ["save", "make current"] as const) {
      let current = made.revision;
      const { fn } = fakeFetch((c) => {
        if (c.init?.method === "POST" && c.url.endsWith("/agents")) return json(201, { ...made, warnings });
        if (c.init?.method === "POST") return json(200, { ...made, revision: (current = JSON.parse(String(c.init.body)).revision) });
        if (c.init?.method === "PUT") return json(200, { ...made, revision: (current = "rev-2"), warnings: [] });
        return json(200, { ...made, revision: current });
      });
      const v2 = createClient({ fetch: fn });
      await v2.createAgent({ definition: made.definition });
      expect((await v2.getAgent("a1")).agent.warnings).toEqual(warnings);
      if (later === "save") await v2.updateDefinition("a1", { definition: { version: 2 } }, "rev-1");
      else await v2.setCurrent("a1", "rev-0");
      await v2.setCurrent("a1", "rev-1");
      expect((await v2.getAgent("a1")).agent.warnings, `after a ${later}, the first revision again`).toBeUndefined();
    }
  });

  it("lists archived agents with the server's list parameter, and archives through its route", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { agents: [], next_cursor: null }));
    const v2 = createClient({ fetch: fn });
    await v2.listAgents({ archived: true });
    await v2.archiveAgent("a 1");
    await v2.setCurrent("a1", "rev-1");
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual(["GET /v2/agents?archived=true", "POST /v2/agents/a%201/archive", "POST /v2/agents/a1/current"]);
    expect(JSON.parse(String(calls[2].init?.body))).toEqual({ revision: "rev-1" });
  });
});

describe("review fixes", () => {
  it("reads a file's bytes as text, even a JSON file the server labels application/json", async () => {
    const { fn } = fakeFetch(() => json(200, { a: 1 }));
    const text = await createClient({ fetch: fn }).readFile("r1", "out.json");
    expect(typeof text).toBe("string");
    expect(text).toBe('{"a":1}');
  });

  it("reads a run file's bytes as a Blob of its type with the session's credentials, and a 401 ends the session", async () => {
    const { fn, calls } = fakeFetch(() => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } }));
    const signal = new AbortController().signal;
    const page = await createClient({ fetch: fn }).readFileBlob("r 1", "pages/a b/1.png", signal);
    expect(page).toBeInstanceOf(Blob);
    expect(page.type).toBe("image/png");
    const bytes = await new Promise<ArrayBuffer>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.readAsArrayBuffer(page); });
    expect([...new Uint8Array(bytes)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(calls[0].url).toBe("/v2/runs/r%201/files/pages/a%20b/1.png");
    expect(calls[0].init).toMatchObject({ method: "GET", credentials: "same-origin", signal });
    const onSignedOut = vi.fn();
    const refused = fakeFetch(() => json(401, { error: { code: "unauthenticated", message: "Sign in." } }));
    await expect(createClient({ fetch: refused.fn, onSignedOut }).readFileBlob("r1", "pages/1.png")).rejects.toMatchObject({ status: 401 });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it("refuses a file ref with a . or .. segment, which the URL would climb out of the run's files with, and gives it no URL", async () => {
    // Encoded or not, a URL drops "." and climbs "..": /v2/runs/r1/files/../../r2/files/x is r2's file, read under the
    // reader's own credentials. A tool's output names its pages, so a ref is not the server's own word.
    const { fn, calls } = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "image/png" } }));
    const client = createClient({ fetch: fn });
    for (const ref of ["../../r2/files/x.png", "pages/../../../r2/files/x.png", "./x.png", "pages/.", "..", "pages/./1.png"]) {
      await expect(client.readFileBlob("r1", ref), ref).rejects.toThrow(`Not a run file's path: ${ref}`);
      await expect(client.readFile("r1", ref), ref).rejects.toThrow(`Not a run file's path: ${ref}`);
      // A URL is asked for as a page draws: none, so the page leaves that file's link out rather than fail.
      expect(client.fileUrl("r1", ref), ref).toBeUndefined();
    }
    expect(calls).toEqual([]);
    // A name that only starts or ends with dots is a name.
    await client.readFileBlob("r1", "pages/..1/.x/a..png");
    expect(calls.map((c) => c.url)).toEqual(["/v2/runs/r1/files/pages/..1/.x/a..png"]);
    expect(client.fileUrl("r1", ".hidden/1.png")).toBe("/v2/runs/r1/files/.hidden/1.png");
  });

  it("keeps following a settled run while the server says it has more rows", async () => {
    const first = running.body as unknown as TimelinePage;
    const pages = [{ ...first, final: true, has_more: true }, { ...first, reset: false, rows: [], final: true, has_more: false, next_after: first.next_after + 1 }];
    const { fn, calls } = fakeFetch(() => json(200, pages.shift()));
    await follow(createClient({ fetch: fn }), "r1", { onRows: () => {}, waitMs: 1, minDelayMs: 0 });
    expect(calls.length).toBe(2);
  });

  it("an aborted follow passes its signal to the request and publishes nothing after the abort", async () => {
    const page = running.body as unknown as TimelinePage;
    const ctl = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const fn = (async (_url: string, init?: RequestInit) => { seenSignal = init?.signal; ctl.abort(); return json(200, { ...page, final: false }); }) as typeof fetch;
    let published = 0;
    await follow(createClient({ fetch: fn }), "r1", { onRows: () => { published++; }, signal: ctl.signal, waitMs: 1, minDelayMs: 0 });
    expect(seenSignal).toBe(ctl.signal);
    expect(published).toBe(0);
  });

  it("asks for the next page of runs with the server's cursor", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { runs: [], next_cursor: null }));
    await createClient({ fetch: fn }).listRuns(50, "c2");
    expect(calls[0].url).toBe("/v2/runs?limit=50&cursor=c2");
  });
});

describe("paging", () => {
  it("asks for the next page of agents, revisions and an agent's runs with the server's cursor", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { agents: [], revisions: [], runs: [], next_cursor: null }));
    const v2 = createClient({ fetch: fn });
    await v2.listAgents({ cursor: "a2" });
    await v2.listAgents({ archived: true, cursor: "a3" });
    await v2.listRevisions("x", "r2");
    await v2.listAgentRuns("x", 50, "u2");
    await v2.listAgentRuns("x", 50, "u3", true);
    expect(calls.map((c) => c.url)).toEqual(["/v2/agents?cursor=a2", "/v2/agents?archived=true&cursor=a3", "/v2/agents/x/revisions?cursor=r2", "/v2/agents/x/runs?limit=50&cursor=u2", "/v2/agents/x/runs?limit=50&cursor=u3&archived=true"]);
  });

  it("reads every page: all() follows next_cursor to the end", async () => {
    const pages = [{ agents: [{ agent_id: "a" }], next_cursor: "c2" }, { agents: [{ agent_id: "b" }], next_cursor: null }];
    const { fn } = fakeFetch(() => json(200, pages.shift()));
    const v2 = createClient({ fetch: fn });
    const all = await allPages((cursor) => v2.listAgents({ cursor }), (p) => p.agents);
    expect(all.map((a) => a.agent_id)).toEqual(["a", "b"]);
  });
});

describe("the owner's session", () => {
  it("reads a server without accounts by its answer (accounts: false), as any other session read", async () => {
    const { fn } = fakeFetch(() => json(200, { accounts: false, secrets_writable: true }));
    expect(await createClient({ fetch: fn }).session()).toEqual({ status: 200, body: { accounts: false, secrets_writable: true } });
  });
  it("signs in and sets up as same-origin JSON, signs this browser out, and signs out everywhere", async () => {
    const { fn, calls } = fakeFetch(() => json(200, { signed_in: true }));
    const v2 = createClient({ fetch: fn });
    await v2.signIn("pw-1"); await v2.setup("pw-2", "c-1"); await v2.signOut(); await v2.signOutEverywhere();
    expect(calls.map((c) => `${c.init?.method} ${c.url} ${c.init?.body}`)).toEqual([
      'POST /v2/auth/sign-in {"password":"pw-1"}', 'POST /v2/setup {"password":"pw-2","code":"c-1"}', "POST /v2/auth/sign-out {}", "POST /v2/auth/sign-out-everywhere {}",
    ]);
    expect(calls.every((c) => c.init?.credentials === "same-origin")).toBe(true);
  });
});

describe("setup's import status", () => {
  it("sends the projects chosen at setup by id, and no import at all when none is", async () => {
    const { fn, calls } = fakeFetch(() => json(201, { signed_in: true }));
    const v2 = createClient({ fetch: fn });
    await v2.setup("pw-1", undefined, ["imp-a", "imp-b"]); await v2.setup("pw-2", undefined, []);
    expect(calls.map((c) => c.init?.body)).toEqual(['{"password":"pw-1","import":["imp-a","imp-b"]}', '{"password":"pw-2"}']);
  });
  it("reads a 200 that says there is no offer as none, and a 404 (no such route without accounts, or to a caller not signed in) or a 403 too", async () => {
    const answers: [number, unknown][] = [
      [200, { offer: false }],
      [404, { error: { code: "not_found", message: "no route /v2/setup/import", retryable: false } }],
      [403, { error: { code: "forbidden", message: "this read must come from this server's page", retryable: false } }],
    ];
    const { fn, calls } = fakeFetch(() => json(...answers.shift()!));
    const v2 = createClient({ fetch: fn });
    expect([await v2.setupImport(), await v2.setupImport(), await v2.setupImport()]).toEqual([null, null, null]);
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual(Array(3).fill("GET /v2/setup/import"));
  });
  it("passes an offer and an import's state through as the server says them", async () => {
    const answers: unknown[] = [{ counting: true }, { projects: 1, sessions: 2 }, { state: "done", agents: 1, runs: 2, skipped: 0 }];
    const { fn } = fakeFetch(() => json(200, answers.shift()));
    const v2 = createClient({ fetch: fn });
    expect([await v2.setupImport(), await v2.setupImport(), await v2.setupImport()]).toEqual([{ counting: true }, { projects: 1, sessions: 2 }, { state: "done", agents: 1, runs: 2, skipped: 0 }]);
  });
});

describe("follow's pace", () => {
  it("waits at least minDelayMs between polls, even when the server says poll_after_ms 0 on unchanged pages", async () => {
    const page = running.body as unknown as TimelinePage;
    const pages = [page, ...[1, 2, 3].map((n) => ({ ...page, reset: false, rows: [], unchanged: true, poll_after_ms: 0, final: false, next_after: page.next_after + n })), { ...page, reset: false, rows: [], unchanged: true, final: true, has_more: false }];
    const at: number[] = [];
    const fn = (async () => { at.push(Date.now()); return json(200, pages.shift()); }) as typeof fetch;
    await follow(createClient({ fetch: fn }), "r1", { onRows: () => {}, waitMs: 1, minDelayMs: 40 });
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(gaps.length).toBe(4);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(35);
  });
});

describe("newestRuns", () => {
  // `total` runs, newest first, `size` of them on each page however many are asked for; the cursor is an offset.
  const list = (total: number, size: number) => {
    const asked: [number, string | null][] = [];
    const page = async (limit: number, cursor: string | null) => {
      asked.push([limit, cursor]);
      const from = Number(cursor ?? 0), end = from + Math.min(size, limit);
      return { runs: Array.from({ length: Math.max(0, Math.min(end, total) - from) }, (_, i) => ({ run_id: `r${from + i}` })) as never[], next_cursor: end < total ? String(end) : null };
    };
    return { page, asked };
  };
  it("reads on over short pages until it has the runs wanted, or the list ends", async () => {
    const short = list(30, 3);
    const read = await newestRuns(short.page, 10);
    expect(read.runs.map((r) => r.run_id)).toEqual(Array.from({ length: 10 }, (_, i) => `r${i}`));
    expect([read.more, short.asked.length]).toEqual([true, 4]);
    const all = await newestRuns(list(8, 3).page, 10);
    expect([all.runs.length, all.more]).toEqual([8, false]);
  });
  it("reads full pages as before: one for a page's worth, two for 100", async () => {
    const one = list(500, 50), two = list(500, 50);
    await newestRuns(one.page, 10); await newestRuns(two.page, 100);
    expect([one.asked, two.asked]).toEqual([[[10, null]], [[50, null], [50, "50"]]]);
  });
  it("goes on past an empty page, counts a shifted run once, and ends with a server that never stops answering a cursor", async () => {
    const pages = [{ runs: [{ run_id: "a" }], next_cursor: "1" }, { runs: [], next_cursor: "2" }, { runs: [{ run_id: "a" }, { run_id: "b" }], next_cursor: null }];
    expect((await newestRuns(async () => pages.shift() as never, 10)).runs.map((r) => r.run_id)).toEqual(["a", "b"]);
    let reads = 0;
    expect((await newestRuns(async () => (reads++, { runs: [], next_cursor: "same" }), 10)).more).toBe(true);
    expect(reads).toBe(40);
  });
});

describe("allPages and a 422", () => {
  it("asks each page with the cursor the last one gave, from none, and stops at the page with none", async () => {
    const pages = [{ agents: [{ agent_id: "a" }], next_cursor: "c1" }, { agents: [{ agent_id: "b" }], next_cursor: "c2" }, { agents: [{ agent_id: "c" }], next_cursor: null }];
    const asked: (string | null)[] = [];
    const all = await allPages(async (cursor) => { asked.push(cursor); return pages.shift()!; }, (p) => p.agents);
    expect(asked).toEqual([null, "c1", "c2"]);
    expect(all.map((a) => a.agent_id)).toEqual(["a", "b", "c"]);
  });

  it("carries a 422's field issues on the ClientError, so the editor shows them by field", async () => {
    const { fn } = fakeFetch(() => json(invalid.status, invalid.body));
    const err = await createClient({ fetch: fn }).updateDefinition("a1", { definition: { version: 2 } }, '"rev-1"').catch((e) => e);
    expect(err).toBeInstanceOf(ClientError);
    expect(err.fields).toEqual(invalid.body.error.fields);
    expect(saveError(err)).toEqual({ kind: "invalid", message: invalid.body.error.message, fields: { "definition.harness": invalid.body.error.fields[0].message } });
  });
});

describe("the session's errors", () => {
  it("every refusal on /auth/session is that refusal, a 404 too: a server without accounts answers it 200", async () => {
    for (const status of [500, 401, 503, 404]) {
      const { fn } = fakeFetch(() => json(status, { error: { code: status === 401 ? "unauthenticated" : "internal", message: "refused", retryable: false } }));
      const err = await createClient({ fetch: fn }).session().catch((e) => e);
      expect(err).toBeInstanceOf(ClientError);
      expect(err.status).toBe(status);
    }
  });
});
