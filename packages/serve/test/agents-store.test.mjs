// Agent CRUD and revisions over the one store (agents-store.ts): create, edit (a new revision made current), the dedup that
// makes a PUT sent twice one revision, going back to a prior body as a new revision, If-Match, roll back to an older
// revision, archive, and the views. The argument pin survives a round trip and an equal pin is one revision (the ruling
// learning-1's pin-survival test joins). A real store on a temp file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import {
  agentRevision, agentRevisions, agentView, commitAgent, createAgent, definitionOf, getAgent, listAgents,
  setAgentArchived, setCurrentRevision,
} from "../dist/agents-store.js";
import { uuidv7 } from "../dist/ids.js";
import { RevisionMoved } from "../dist/store/index.js";
import { storeOn } from "./store-helpers.mjs";

const DEF = (over = {}) => ({ name: "Researcher", instructions: "Research the company.", tools: ["read"], ...over });
const SKILLS = { "read/SKILL.md": "Read the site." };

test("create: a new agent and its first revision, current; a given id already here is agent_exists; the body is checked", async (t) => {
  const { store } = await storeOn(t);
  const entry = await createAgent(store, { definition: DEF({ id: "alpha" }), skills: SKILLS });
  assert.equal(entry.agent.id, "alpha");
  assert.equal(entry.version, 1);
  assert.equal(entry.revisions, 1);
  assert.equal(entry.revision.kind, "agentic");
  assert.equal(entry.revision.body.instructions, "Research the company.");
  assert.match(entry.revision.body.skills["read/SKILL.md"], /^[0-9a-f]{64}$/);
  assert.deepEqual(entry.revision.skills, SKILLS, "the skill texts ride on the revision's row");
  assert.equal((await store.agents.get("alpha")).currentRevision, entry.revision.id);
  await assert.rejects(createAgent(store, { definition: DEF({ id: "alpha" }) }), (e) => e instanceof ApiError && e.code === "agent_exists");
  await assert.rejects(createAgent(store, { definition: DEF({ id: "beta", instructions: 3 }) }), (e) => e instanceof ApiError && e.code === "input_invalid");
});

test("a minted id when none is given; list is newest first and leaves archived agents out", async (t) => {
  const { store, clock } = await storeOn(t);
  const a = await createAgent(store, { definition: DEF({ name: "A" }) });
  assert.match(a.agent.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "a UUIDv7");
  clock.now += 10;
  const b = await createAgent(store, { definition: DEF({ name: "B", id: "bravo" }) });
  const ids = (await listAgents(store)).map((e) => e.agent.id);
  assert.deepEqual(ids, [b.agent.id, a.agent.id], "newest first");
  await setAgentArchived(store, "bravo", true);
  assert.deepEqual((await listAgents(store)).map((e) => e.agent.id), [a.agent.id]);
  assert.equal((await getAgent(store, "bravo")).agent.archivedAt !== null, true);
  await setAgentArchived(store, "bravo", false);
  assert.equal((await getAgent(store, "bravo")).agent.archivedAt, null);
  await assert.rejects(setAgentArchived(store, "nobody", true), (e) => e instanceof ApiError && e.code === "not_found");
});

test("edit: a new revision made current; an edit equal to the current writes nothing; going back to a prior body is a new revision", async (t) => {
  const { store, clock } = await storeOn(t);
  let entry = await createAgent(store, { definition: DEF({ id: "a" }), skills: SKILLS });
  const rev1 = entry.revision.id;
  clock.now += 10;
  // The same definition again is the current revision: no new revision, the entry unchanged.
  const same = await commitAgent(store, entry, { definition: DEF({ id: "a" }), skills: SKILLS });
  assert.equal(same.revision.id, rev1);
  assert.equal(same.revisions, 1, "a PUT sent twice makes one revision");
  // An edit: the next revision, made current.
  entry = await commitAgent(store, same, { definition: DEF({ id: "a", instructions: "Research; cite." }), skills: SKILLS });
  assert.notEqual(entry.revision.id, rev1);
  assert.equal(entry.version, 2);
  assert.equal(entry.revisions, 2);
  assert.equal((await store.agents.get("a")).currentRevision, entry.revision.id);
  // Going back to the first body: a new revision (a fresh id), not a return to rev1.
  const back = await commitAgent(store, entry, { definition: DEF({ id: "a" }), skills: SKILLS });
  assert.notEqual(back.revision.id, rev1);
  assert.equal(back.revisions, 3);
});

test("an edit keeps the agent's id, name and description, and carries over the skills, harness and place it leaves out", async (t) => {
  const { store } = await storeOn(t);
  const entry = await createAgent(store, { definition: DEF({ id: "a", harness: "claude-agent", place: { mode: "sandbox", box: "docker" } }), skills: SKILLS });
  // An edit with only new instructions keeps the skills, harness and place from the current revision.
  const next = await commitAgent(store, entry, { definition: DEF({ id: "a", instructions: "Research deeply." }) });
  assert.equal(next.revision.body.harness, "claude-agent");
  assert.deepEqual(next.revision.body.place, { mode: "sandbox", box: "docker" });
  assert.deepEqual(next.revision.skills, SKILLS, "skills carried over when the edit names none");
  // Name or description cannot be changed by an edit.
  await assert.rejects(commitAgent(store, next, { definition: DEF({ id: "a", name: "Renamed", instructions: "x" }) }), (e) => e instanceof ApiError && e.code === "input_invalid");
});

test("an edit changes the description with its new revision, in one write; one that leaves it out keeps it; a stale or refused edit changes neither; the name stays fixed", async (t) => {
  const { store } = await storeOn(t);
  const made = await createAgent(store, { definition: DEF({ id: "a", description: "/opt/code/larkspur-web" }), skills: SKILLS });
  // A description alone is a real edit: the next revision, and the agent's new description, everywhere it is read.
  const described = await commitAgent(store, made, { definition: DEF({ id: "a", description: "Researches companies." }) });
  assert.equal(described.agent.description, "Researches companies.");
  assert.equal(described.revisions, 2, "a description-only edit makes a revision");
  assert.notEqual(described.revision.id, made.revision.id);
  assert.equal((await getAgent(store, "a")).agent.description, "Researches companies.");
  assert.equal((await listAgents(store)).find((e) => e.agent.id === "a").agent.description, "Researches companies.");
  assert.equal(definitionOf(described.agent, described.revision, described.version).description, "Researches companies.");
  // The same description again is the current revision: one revision, as a PUT sent twice makes.
  const again = await commitAgent(store, described, { definition: DEF({ id: "a", description: "Researches companies." }) });
  assert.equal(again.revisions, 2);
  // An edit that leaves it out keeps it.
  const kept = await commitAgent(store, again, { definition: DEF({ id: "a", instructions: "Research; cite." }) });
  assert.equal(kept.agent.description, "Researches companies.");
  assert.equal(kept.revisions, 3);
  // A stale If-Match, and an edit its check refuses, change neither the revision nor the description.
  await assert.rejects(
    commitAgent(store, kept, { definition: DEF({ id: "a", description: "On a stale read." }) }, { ifCurrent: made.revision.id }),
    (e) => e instanceof ApiError && e.code === "precondition_failed",
  );
  await assert.rejects(
    commitAgent(store, kept, { definition: DEF({ id: "a", description: "Refused." }) }, { check: async () => { throw new ApiError("input_invalid", "refused by its check"); } }),
    (e) => e instanceof ApiError && e.message === "refused by its check",
  );
  // At the store itself: a revision whose ifCurrent moved writes no description either.
  await assert.rejects(store.agents.addRevision({ agentId: "a", ifCurrent: made.revision.id, id: "rev-late", kind: "agentic", body: kept.revision.body, description: "Late." }), (e) => e instanceof RevisionMoved);
  let now = await getAgent(store, "a");
  assert.deepEqual([now.agent.description, now.revisions, now.revision.id], ["Researches companies.", 3, kept.revision.id]);
  // The name is still the agent's from its creation, refused in the same shape, in words that name only the name.
  await assert.rejects(commitAgent(store, now, { definition: DEF({ id: "a", name: "Renamed", description: "With a new name." }) }), (e) => {
    assert.ok(e instanceof ApiError && e.code === "input_invalid");
    assert.deepEqual(e.extra.fields.map((f) => [f.field, f.reason]), [["definition.name", "not_allowed"]]);
    assert.doesNotMatch(e.extra.fields[0].message, /description/);
    return true;
  });
  now = await getAgent(store, "a");
  assert.deepEqual([now.agent.name, now.agent.description, now.revisions], ["Researcher", "Researches companies.", 3]);
});

test("If-Match: an edit on a stale current revision is precondition_failed and writes nothing", async (t) => {
  const { store } = await storeOn(t);
  const entry = await createAgent(store, { definition: DEF({ id: "a" }), skills: SKILLS });
  const moved = await commitAgent(store, entry, { definition: DEF({ id: "a", instructions: "Moved on." }), skills: SKILLS });
  await assert.rejects(
    commitAgent(store, entry, { definition: DEF({ id: "a", instructions: "On the old one." }), skills: SKILLS }, { ifCurrent: entry.revision.id }),
    (e) => e instanceof ApiError && e.code === "precondition_failed",
  );
  // The matching If-Match commits.
  const ok = await commitAgent(store, moved, { definition: DEF({ id: "a", instructions: "On the current one." }), skills: SKILLS }, { ifCurrent: moved.revision.id });
  assert.equal(ok.version, 3);
});

test("roll back to an older revision with setCurrent; a revision of another agent is refused", async (t) => {
  const { store } = await storeOn(t);
  const a = await createAgent(store, { definition: DEF({ id: "a" }), skills: SKILLS });
  const rev1 = a.revision.id;
  const a2 = await commitAgent(store, a, { definition: DEF({ id: "a", instructions: "Second." }), skills: SKILLS });
  const rolled = await setCurrentRevision(store, a2, rev1);
  assert.equal(rolled.revision.id, rev1);
  assert.equal(rolled.version, 1, "the first revision is current again");
  assert.equal(rolled.revisions, 2, "both revisions are kept");
  const b = await createAgent(store, { definition: DEF({ id: "b" }), skills: SKILLS });
  await assert.rejects(setCurrentRevision(store, b, rev1), (e) => e instanceof ApiError && e.code === "not_found");
});

test("revisions: newest first, each with its number, the current one marked; one that is not the agent's is null", async (t) => {
  const { store } = await storeOn(t);
  const a = await createAgent(store, { definition: DEF({ id: "a" }), skills: SKILLS });
  const a2 = await commitAgent(store, a, { definition: DEF({ id: "a", instructions: "Second." }), skills: SKILLS });
  const rows = await agentRevisions(store, "a");
  assert.deepEqual(rows.map((r) => [r.version, r.current]), [[2, true], [1, false]], "newest first, current marked");
  const one = await agentRevision(store, "a", a.revision.id);
  assert.equal(one.version, 1);
  assert.equal(one.current, false);
  assert.equal(await agentRevision(store, "a", "not-a-revision"), null);
  // A revision of another agent is not this agent's.
  const b = await createAgent(store, { definition: DEF({ id: "b" }), skills: SKILLS });
  assert.equal(await agentRevision(store, "a", b.revision.id), null);
  void a2;
});

// Two minted in one millisecond keep their order (the cause of revisions numbered out of order on a fast machine: two
// edits in one millisecond tie on created_at, and the listing's tie-break is the id). The clock is the test's own.
test("ids minted in one millisecond, or after the clock steps back, each sort after the one before; a later millisecond starts the count again", () => {
  // Past every time this process has minted in (the minting state is the module's), so each step below is the test's.
  const base = Date.now() + 3_600_000;
  const timeOf = (id) => parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  const countOf = (id) => parseInt(id.slice(15, 18), 16);
  const ids = [];
  for (let i = 0; i < 5000; i += 1) ids.push(uuidv7(base)); // past 4096 in one millisecond: the count spills into the next
  const stepped = uuidv7(base - 1000);
  const later = uuidv7(base + 5);
  ids.push(stepped, later);
  for (let i = 1; i < ids.length; i += 1) assert.ok(ids[i - 1] < ids[i], `${ids[i - 1]} sorts before ${ids[i]}`);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)), "each is a UUIDv7");
  assert.deepEqual([timeOf(ids[0]), countOf(ids[0]), countOf(ids[1])], [base, 0, 1], "the first in a millisecond counts 0, the next 1");
  assert.equal(timeOf(stepped), base + 1, "a clock that stepped back keeps the last millisecond");
  assert.deepEqual([timeOf(later), countOf(later)], [base + 5, 0], "a later millisecond is its own, and its count starts at 0");
  // One minted as of a past time (eval-previous.ts's seeded runs) carries that time, and leaves the count alone.
  const past = uuidv7({ at: base - 86_400_000 });
  const next = uuidv7(base + 5);
  assert.ok(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(past), "an id as of a past time is a UUIDv7");
  assert.equal(timeOf(past), base - 86_400_000, "an id as of a past time carries that time");
  assert.deepEqual([timeOf(next), countOf(next)], [base + 5, 1], "and the next minted counts on from the one before it");
});

test("tool settings survive a round trip, sorted, and equal settings are one revision; a change is a new revision", async (t) => {
  const { store } = await storeOn(t);
  const withSet = (set) => DEF({ id: "a", tool_settings: set });
  const entry = await createAgent(store, { definition: withSet({ web_search: { provider: "exa-keyless" }, web_fetch: { provider: "parallel" } }), skills: SKILLS });
  const def = definitionOf(entry.agent, entry.revision, entry.version);
  assert.deepEqual(Object.entries(def.tool_settings), [["web_fetch", { provider: "parallel" }], ["web_search", { provider: "exa-keyless" }]], "kept, sorted");
  // The same settings, the tools in another order, are the same revision: none is added (the basis the pin's "equal pins =
  // one revision" rides on once it is wired through tool-plane's canonicalToolSettings).
  const again = await commitAgent(store, entry, { definition: withSet({ web_fetch: { provider: "parallel" }, web_search: { provider: "exa-keyless" } }), skills: SKILLS });
  assert.equal(again.revision.id, entry.revision.id, "equal settings are one revision");
  assert.equal(again.revisions, 1);
  const changed = await commitAgent(store, again, { definition: withSet({ web_search: { provider: "parallel" } }), skills: SKILLS });
  assert.notEqual(changed.revision.id, entry.revision.id);
  assert.equal(changed.revisions, 2);
});

test("tool settings go through the one copy: an argument pin is checked, kept canonical (keys sorted), and an equal pin is one revision; a bad setting is refused", async (t) => {
  const { store } = await storeOn(t);
  const withPin = (pin) => DEF({ id: "a", tool_settings: { "mcp:github/pull_request_review_write": { pin } } });
  // settingsIssues accepts a valid pin on an MCP tool's key (the request layer's checks are validate.ts's, not this
  // module's); canonicalToolSettings sorts the pin's arguments.
  const entry = await createAgent(store, { definition: withPin({ event: "APPROVE", body: "lgtm" }), skills: SKILLS });
  const def = definitionOf(entry.agent, entry.revision, entry.version);
  assert.deepEqual(def.tool_settings["mcp:github/pull_request_review_write"].pin, { body: "lgtm", event: "APPROVE" }, "the pin is kept, its arguments sorted");
  // The same pin, the arguments in another order, is the same revision: the one copy makes them one body.
  const again = await commitAgent(store, entry, { definition: withPin({ body: "lgtm", event: "APPROVE" }), skills: SKILLS });
  assert.equal(again.revision.id, entry.revision.id, "an equal pin is one revision");
  assert.equal(again.revisions, 1);
  // A different pin is a new revision.
  const changed = await commitAgent(store, again, { definition: withPin({ event: "REQUEST_CHANGES" }), skills: SKILLS });
  assert.notEqual(changed.revision.id, entry.revision.id);
  // A tool setting the one copy refuses (a provider that is not offered) is an input error, nothing written.
  await assert.rejects(createAgent(store, { definition: DEF({ id: "b", tool_settings: { web_search: { provider: "nope" } } }) }), (e) => e instanceof ApiError && e.code === "input_invalid");
});

test("fal's only_listed survives a save and a read through the one copy, beside its models; dropping it is a new revision", async (t) => {
  const { store } = await storeOn(t);
  const withFal = (fal) => DEF({ id: "a", tools: ["read", "fal"], tool_settings: { fal } });
  const entry = await createAgent(store, { definition: withFal({ models: ["fal-ai/flux/schnell"], only_listed: true }), skills: SKILLS });
  assert.deepEqual(entry.revision.body.toolSettings.fal, { models: ["fal-ai/flux/schnell"], only_listed: true }, "the revision body keeps it, as a run's host reads it");
  const read = await getAgent(store, "a");
  assert.deepEqual(definitionOf(read.agent, read.revision, read.version).tool_settings.fal, { models: ["fal-ai/flux/schnell"], only_listed: true }, "read back as saved");
  const loose = await commitAgent(store, read, { definition: withFal({ models: ["fal-ai/flux/schnell"] }), skills: SKILLS });
  assert.notEqual(loose.revision.id, entry.revision.id, "the same models without it are another revision");
});

test("agentView: the contract shape, its skills with sizes, the sign-ins and run counts the caller passes in", async (t) => {
  const { store } = await storeOn(t);
  const entry = await createAgent(store, { definition: DEF({ id: "a" }), skills: SKILLS });
  const view = agentView(entry, "http://console.example", { runs: { count: 3, live: 1 }, signIns: [{ key: "default", provider: "browserbase", state: "ready", held_by: null, verified_at: null }] });
  assert.equal(view.agent_id, "a");
  assert.equal(view.kind, "agentic");
  assert.equal(view.revision, entry.revision.id);
  assert.deepEqual(view.runs, { count: 3, live: 1 });
  assert.equal(view.sign_ins.length, 1);
  assert.equal(view.skills[0].path, "read/SKILL.md");
  assert.equal(view.skills[0].size_bytes, Buffer.byteLength("Read the site.", "utf8"));
  assert.equal(view.home_etag, `"${entry.revision.id}"`);
  assert.equal(view.definition.id, "a");
  assert.match(view.created_at, /^\d{4}-\d{2}-\d{2}T/);
});

test("two servers on one store race an If-Match edit of the same revision: exactly one lands, the other is precondition_failed, and the store's write is the guarantee", async (t) => {
  const first = await storeOn(t);
  const { store: second } = await storeOn(t, { file: first.file, role: "runner" });
  const entry = await createAgent(first.store, { definition: DEF({ id: "raced" }), skills: SKILLS });
  // Both read the same current revision and both checks pass before either writes: each server's own reads agree, so only
  // the store's conditional write can tell them apart.
  let arrived = 0;
  let release;
  const both = new Promise((resolve) => (release = resolve));
  const check = async () => {
    if (++arrived === 2) release();
    await both;
  };
  const edits = await Promise.allSettled([
    commitAgent(first.store, entry, { definition: DEF({ id: "raced", instructions: "From the first." }), skills: SKILLS }, { ifCurrent: entry.revision.id, check }),
    commitAgent(second, entry, { definition: DEF({ id: "raced", instructions: "From the second." }), skills: SKILLS }, { ifCurrent: entry.revision.id, check }),
  ]);
  assert.deepEqual(edits.map((e) => e.status).sort(), ["fulfilled", "rejected"]);
  const lost = edits.find((e) => e.status === "rejected");
  assert.ok(lost.reason instanceof ApiError && lost.reason.code === "precondition_failed", String(lost.reason));
  const now = await getAgent(first.store, "raced");
  assert.equal(now.revisions, 2, "one revision added, not two");
  assert.equal(now.revision.parent, entry.revision.id, "on the revision both read");
  // And at the store itself: an addRevision on a current revision that moved writes nothing.
  const { RevisionMoved } = await import("../dist/store/index.js");
  await assert.rejects(second.agents.addRevision({ agentId: "raced", ifCurrent: entry.revision.id, id: "rev-late", kind: "agentic", body: now.revision.body }), (e) => e instanceof RevisionMoved && e.current === now.revision.id);
  assert.equal((await getAgent(first.store, "raced")).revisions, 2);
});
