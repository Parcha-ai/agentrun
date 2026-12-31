import { describe, expect, it, vi } from "vitest";
import { createClient } from "./client";
import { asksPerson, needsPerson } from "./needs";
import { NO_MESSAGES, runState } from "./runState";
import { teamState } from "./team";
import type { Run } from "./v2";

const ask = { question: "Which region?", asked_at: "2026-12-06T00:00:05.000Z" };
const base = { run_id: "r1", agent_id: "a1", kind: "agentic", status: "input_required", title: "Refund", error: null, review: null, archived_at: null };
const open = { ...base, state: "waiting", pending: { kind: "question", ...ask } } as unknown as Run;
const paused = { ...base, state: "idle", pending: { kind: "stopped", pause: "question", ...ask } } as unknown as Run;
const serving = (body: unknown) => createClient({ fetch: vi.fn(async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch });

describe("a run its host paused at its question", () => {
  it("is read as one that asks, on its own and in every list", async () => {
    expect(await serving(paused).getRun("r1")).toEqual(open);
    const v2 = serving({ runs: [paused, open], next_cursor: null });
    for (const page of [await v2.listRuns(), await v2.listAgentRuns("a1"), await v2.listFactoryRuns("active"), await v2.listRunsNeedingPerson()]) expect(page.runs).toEqual([open, open]);
  });

  it("needs its person, and a message answers its question", async () => {
    const run = await serving(paused).getRun("r1");
    expect([asksPerson(run), needsPerson(run), teamState(run)]).toEqual([true, true, "needs_you"]);
    const state = runState(run.status, run.state, run.kind, { ...NO_MESSAGES, answer: true }, true, null, null, null, run.pending, run);
    expect([state.cause, state.messageMode]).toEqual(["asks", "answer"]);
  });

  it("asks still where its words can't be read, and a stopped run asks nobody", async () => {
    const withheld = await serving({ ...paused, pending: { kind: "stopped", pause: "question" } }).getRun("r1");
    expect([withheld.state, withheld.pending]).toEqual(["waiting", null]);
    const stopped = { ...paused, pending: { kind: "stopped" } };
    expect(await serving(stopped).getRun("r1")).toEqual(stopped);
  });
});
