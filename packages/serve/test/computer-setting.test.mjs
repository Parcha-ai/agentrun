// An agent's computers (computer-setting.ts): a list, `computers: [{kind, provider?}]`, on its revision, with the v2
// `place` its run's computer's view one to one where it can say it ({mode: runner} = []; {mode: sandbox, box: X} =
// [{kind: sandbox, provider: X}]). Writing either sets both; both given must agree; an edit that names neither keeps the
// agent's.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserBeside, computerIssues, computerKeptBefore, computerOfPlace, computersIssues, placeOfComputer, settingConflict, settingOfDefinition, withBrowserPick } from "../dist/computer-setting.js";
import { definitionIssues } from "../dist/validate.js";
import { bodyOf } from "../dist/store/agent-body.js";
import { wantsComputer, wantsOn } from "../dist/workspace/agent-computer.js";
import { agent, serve } from "./support.mjs";

test("the setting and its place map one to one where a place can say it; a desktop, phone or browser reads runner", () => {
  assert.deepEqual(placeOfComputer({ kind: "none" }), { mode: "runner" });
  assert.deepEqual(placeOfComputer({ kind: "sandbox", provider: "daytona" }), { mode: "sandbox", box: "daytona" });
  for (const kind of ["desktop", "phone", "browser"]) assert.deepEqual(placeOfComputer({ kind, provider: "x" }), { mode: "runner" }, kind);
  assert.deepEqual(computerOfPlace({ mode: "runner" }), { kind: "none" });
  assert.deepEqual(computerOfPlace({ mode: "sandbox", box: "docker" }), { kind: "sandbox", provider: "docker" });
});

test("computers is a list, at most one of each kind and one sandbox, desktop or phone: [] is none, and a browser beside a shell takes its provider alone", () => {
  const at = (value) => computersIssues(value, "definition.computers").map((one) => [one.field, one.reason]);
  assert.deepEqual(at([]), [], "none");
  assert.deepEqual(at([{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider: "auto" }]), [], "a sandbox and a browser beside it");
  assert.deepEqual(at([{ kind: "browser", provider: "browserbase", record: true }]), [], "a browser alone keeps its own fields");
  assert.deepEqual(at({ kind: "sandbox", provider: "docker" }), [["definition.computers", "wrong_type"]], "the single computer is no list");
  assert.deepEqual(at([{ kind: "none" }]), [["definition.computers[0].kind", "not_an_option"]], "none is the empty list, never an entry");
  assert.deepEqual(at([{ kind: "browser", provider: "kernel" }, { kind: "browser", provider: "browserbase" }]), [["definition.computers", "not_allowed"]], "a kind twice");
  assert.deepEqual(at([{ kind: "sandbox", provider: "docker" }, { kind: "desktop", provider: "orgo" }]), [["definition.computers", "not_allowed"]], "two shells");
  assert.deepEqual(at([{ kind: "desktop", provider: "orgo" }, { kind: "browser", provider: "auto", record: true }]), [["definition.computers[1]", "not_allowed"]], "a browser beside a shell records nothing of its own");
  assert.deepEqual(at([{ kind: "sandbox", provider: "docker" }, { kind: "browser" }]), [["definition.computers[1]", "missing"]], "each entry is checked as a computer is");
});

test("the run's computer of a list is its shell, else a browser alone, else none; a browser beside a shell picks the browser tool's provider", () => {
  const sandbox = { kind: "sandbox", provider: "docker" };
  assert.deepEqual(settingOfDefinition({ computers: [{ kind: "browser", provider: "kernel" }, sandbox] }), { computer: sandbox, place: { mode: "sandbox", box: "docker" }, computers: [{ kind: "browser", provider: "kernel" }, sandbox] });
  assert.deepEqual(settingOfDefinition({ computers: [{ kind: "browser", provider: "kernel" }] }).computer, { kind: "browser", provider: "kernel" });
  assert.deepEqual(settingOfDefinition({ computers: [] }), { computer: { kind: "none" }, place: { mode: "runner" }, computers: [] });
  assert.deepEqual(settingOfDefinition({ place: { mode: "sandbox", box: "docker" } }).computers, [sandbox], "a place alone says its list");
  assert.equal(settingOfDefinition({ computer: sandbox }), undefined, "the single computer is read by nothing");
  assert.deepEqual(browserBeside({ computers: [sandbox, { kind: "browser", provider: "kernel" }] }), { provider: "kernel" });
  assert.equal(browserBeside({ computers: [{ kind: "browser", provider: "kernel" }] }), undefined, "a browser alone is the computer, not beside one");
  const own = { browser: { permission: "allow" }, read: { permission: "ask" } };
  assert.deepEqual(withBrowserPick(own, { computers: [sandbox, { kind: "browser", provider: "kernel" }] }), { browser: { permission: "allow", provider: "kernel" }, read: { permission: "ask" } });
  assert.equal(withBrowserPick(own, { computers: [sandbox, { kind: "browser", provider: "auto" }] }), own, "auto picks nothing");
  assert.deepEqual(withBrowserPick(undefined, { computers: [sandbox, { kind: "browser", provider: "kernel" }] }), { browser: { provider: "kernel" } });
});

test("a definition names computers, never computer; a browser beside a shell is one of the plane's, and not named twice with tool_settings.browser", () => {
  const issues = (extra) => definitionIssues({ name: "a", instructions: "Answer.", ...extra }).map((one) => [one.field, one.reason, one.message]);
  assert.deepEqual(issues({ computer: { kind: "sandbox", provider: "docker" } }), [["definition.computer", "not_allowed", "The definition keeps no field computer: its computers are a list, computers."]]);
  const beside = (browser, extra = {}) => issues({ computers: [{ kind: "sandbox", provider: "docker" }, { kind: "browser", ...browser }], ...extra }).map(([field, reason]) => [field, reason]);
  assert.deepEqual(beside({ provider: "auto" }), []);
  assert.deepEqual(beside({ provider: "kernel" }), []);
  assert.deepEqual(beside({ provider: "local-chrome" }), [["definition.computers[1].provider", "not_an_option"]], "a computer provider's id is no plane pick");
  assert.deepEqual(beside({ provider: "kernel" }, { tool_settings: { browser: { provider: "browserbase" } } }), [["definition.computers[1].provider", "invalid"]], "two picks");
  assert.deepEqual(beside({ provider: "auto" }, { tool_settings: { browser: { permission: "deny" } } }), [["definition.computers[1]", "invalid"]], "named and denied");
  assert.deepEqual(issues({ computers: [{ kind: "browser", provider: "browserbase" }], tool_settings: { browser: { provider: "kernel" } } }), [], "a browser alone is the computer, whose provider is its own");
});

test("a revision body keeps computers, one of each kind; one kept with computer before them is refused a run, in words", () => {
  const A = { kind: "agentic", instructions: "Answer." };
  assert.deepEqual(bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider: "auto" }] }).body.computers, [{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider: "auto" }]);
  assert.throws(() => bodyOf({ ...A, computers: [{ kind: "sandbox", provider: "docker" }, { kind: "sandbox", provider: "e2b" }] }), /the computers name a kind twice/);
  assert.match(computerKeptBefore({ computer: { kind: "sandbox", provider: "docker" } }), /^This agent's revision was saved with `computer`, which this server no longer reads/);
  assert.equal(computerKeptBefore({ computers: [] }), undefined);
  assert.equal(computerKeptBefore({ place: { mode: "runner" } }), undefined);
  assert.match(computerKeptBefore({ computers: [{ kind: "none", needs: ["ffmpeg"] }] }), /names a computer of kind none in `computers`, with needs, which no run keeps/);
  assert.match(computerKeptBefore({ computers: [{ kind: "none" }] }), /names a computer of kind none in `computers`, which no run keeps/);
  assert.equal(computerKeptBefore({ computers: [{ kind: "sandbox", provider: "docker", needs: ["ffmpeg"] }] }), undefined);
});

test("through the API: a definition with computer is 422; a sandbox with a browser beside it saves, reads back as given, and is placed by its sandbox; a revision kept with computer is refused a run", async (t) => {
  const { api, store } = await serve(t);
  const old = await api("POST", "/agents", agent("old", { computer: { kind: "none" } }));
  assert.equal(old.status, 422, JSON.stringify(old.body));
  assert.deepEqual(old.body.error.fields.map((one) => one.field), ["definition.computer"]);
  const both = [{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider: "kernel" }];
  const made = await api("POST", "/agents", agent("both", { computers: both }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.definition.computers, made.body.definition.place], [both, { mode: "sandbox", box: "docker" }]);
  assert.deepEqual((await api("GET", "/agents/both")).body.definition.computers, both);
  await store.agents.create({ id: "kept", name: "kept" }, { id: "kept-1", kind: "agentic", body: { instructions: "Answer.", skills: {}, tools: [], computer: { kind: "sandbox", provider: "docker", image: "big" }, place: { mode: "sandbox", box: "docker" } } });
  const run = await api("POST", "/agents/kept/runs", { input: { content: "Go." } });
  assert.equal(run.status, 409, JSON.stringify(run.body));
  assert.equal(run.body.error.code, "agent_not_runnable");
  assert.match(run.body.error.message, /saved with `computer`, which this server no longer reads: save the agent again with `computers`/);
  // A computer of kind none in the list, which a save refuses, kept by a write around it: its needs are never dropped
  // in silence for a run with no computer.
  const none = await api("POST", "/agents", agent("none", { computers: [{ kind: "none", needs: ["ffmpeg"] }] }));
  assert.equal(none.status, 422, JSON.stringify(none.body));
  assert.deepEqual(none.body.error.fields.map((one) => one.field), ["definition.computers[0].kind"]);
  await store.agents.create({ id: "needy", name: "needy" }, { id: "needy-1", kind: "agentic", body: { instructions: "Answer.", skills: {}, tools: [], computers: [{ kind: "none", needs: ["ffmpeg"] }], place: { mode: "runner" } } });
  const needy = await api("POST", "/agents/needy/runs", { input: { content: "Go." } });
  assert.equal(needy.status, 409, JSON.stringify(needy.body));
  assert.equal(needy.body.error.code, "agent_not_runnable");
  assert.match(needy.body.error.message, /kind none in `computers`, with needs, which no run keeps/);
});

test("a computer is {kind, provider?, image?}: a kind of the five, a provider for every kind but none, an image by name, nothing else", () => {
  const reasons = (value) => computerIssues(value, "definition.computer").map((issue) => issue.reason);
  assert.deepEqual(reasons({ kind: "none" }), []);
  assert.deepEqual(reasons({ kind: "phone", provider: "phone-harness" }), []);
  assert.deepEqual(reasons({ kind: "desktop", provider: "orgo", image: "windows" }), []);
  assert.deepEqual(reasons("sandbox"), ["wrong_type"]);
  assert.deepEqual(reasons({ kind: "tablet", provider: "x" }), ["not_an_option"]);
  assert.deepEqual(reasons({ provider: "x" }), ["missing"]);
  assert.deepEqual(reasons({ kind: "desktop" }), ["missing"]);
  assert.deepEqual(reasons({ kind: "none", provider: "docker" }), ["not_allowed"]);
  assert.deepEqual(reasons({ kind: "sandbox", provider: "docker", region: "x" }), ["not_allowed"]);
  const none = computerIssues({ kind: "none", image: "windows" }, "definition.computer");
  assert.deepEqual(none.map((issue) => [issue.field, issue.reason, issue.message]), [["definition.computer", "not_allowed", "no computer names no image"]]);
  for (const image of ["", " windows", 3]) {
    assert.deepEqual(computerIssues({ kind: "desktop", provider: "orgo", image }, "definition.computer").map((issue) => [issue.field, issue.reason]), [["definition.computer.image", "invalid"]], JSON.stringify(image));
  }
  assert.deepEqual(settingConflict([{ kind: "sandbox", provider: "docker" }], { mode: "sandbox", box: "docker" }, "definition"), []);
  assert.deepEqual(settingConflict([{ kind: "sandbox", provider: "modal", image: "python:3.12" }], { mode: "sandbox", box: "modal" }, "definition"), [], "a place says no image, so it can't contradict one");
  assert.deepEqual(settingConflict([{ kind: "desktop", provider: "e2b" }], { mode: "sandbox", box: "docker" }, "definition").map((issue) => issue.field), ["definition.place"]);
  assert.deepEqual(settingConflict([{ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 } }], { mode: "sandbox", box: "daytona" }, "definition"), [], "a place says no GPUs, and agrees");
});

test("a sandbox's gpu is { type, count } in checkGpu's words: a GPU type name and a whole count from 1; only a sandbox takes one", () => {
  const issues = (gpu, kind = "sandbox") => computerIssues({ kind, provider: "daytona", gpu }, "definition.computer").map((issue) => [issue.field, issue.reason]);
  assert.deepEqual(issues({ type: "H100", count: 2 }), []);
  assert.deepEqual(issues({ type: "A100-80GB", count: 1 }), []);
  assert.deepEqual(issues({ type: "H100", count: 1 }, "desktop"), [["definition.computer", "not_allowed"]]);
  for (const gpu of ["H100", null, [], { type: "H100", count: 1, region: "earth" }]) assert.deepEqual(issues(gpu), [["definition.computer.gpu", "wrong_type"]], JSON.stringify(gpu));
  assert.equal(computerIssues({ kind: "sandbox", provider: "daytona", gpu: "H100" }, "definition.computer")[0].message, "gpu is { type, count }: a GPU type this provider declares, and how many");
  assert.deepEqual(issues({ count: 1 }), [["definition.computer.gpu.type", "missing"]]);
  assert.deepEqual(issues({ type: "H 100", count: 1 }), [["definition.computer.gpu.type", "wrong_type"]]);
  for (const count of [0, 1.5, "1", undefined]) assert.deepEqual(issues({ type: "H100", count }), [["definition.computer.gpu.count", "wrong_type"]], JSON.stringify(count));
});

test("a sandbox's volumes map absolute paths to volume names, in checkVolumes' words; only a sandbox takes them", () => {
  const issues = (volumes, kind = "sandbox") => computerIssues({ kind, provider: "modal", volumes }, "definition.computer").map((issue) => [issue.field, issue.reason]);
  assert.deepEqual(issues({ "/data": "cache-1", "/models": "weights.v2" }), []);
  assert.deepEqual(issues({ "/data": "cache-1" }, "desktop"), [["definition.computer", "not_allowed"]]);
  for (const volumes of [{}, { data: "v" }, { "/proc/x": "v" }, { "/workspace": "v" }, { "/a/../b": "v" }, { "/data": "../v" }, { "/data": "-v" }, { "/a": "v", "/b": "v" }, { "/a": "v", "/a/b": "w" }, { "/data": "v".repeat(48) }, "cache", []]) {
    assert.deepEqual(issues(volumes).map(([field]) => field), ["definition.computer.volumes"], JSON.stringify(volumes));
  }
  // 47 characters at most: the server names each at its provider with its owner's tag before it (volume-owner.ts).
  assert.deepEqual(issues({ "/data": "v".repeat(47) }), []);
  assert.match(computerIssues({ kind: "sandbox", provider: "modal", volumes: { "/data": "v".repeat(63) } }, "definition.computer")[0]?.message ?? "", /47 at most/);
});

test("a desktop's or a phone's computer may say its surface (code or tools) and exec (false: no shell); no other kind takes either", () => {
  const issues = (value) => computerIssues(value, "definition.computer").map((issue) => [issue.field, issue.reason]);
  for (const kind of ["desktop", "phone"]) {
    assert.deepEqual(issues({ kind, provider: "x", surface: "code" }), [], kind);
    assert.deepEqual(issues({ kind, provider: "x", surface: "tools", exec: false }), [], kind);
    assert.deepEqual(issues({ kind, provider: "x", exec: true }), [], kind);
  }
  for (const surface of ["both", "", 1, null]) assert.deepEqual(issues({ kind: "desktop", provider: "x", surface }), [["definition.computer.surface", "not_an_option"]], JSON.stringify(surface));
  assert.equal(computerIssues({ kind: "desktop", provider: "x", surface: "both" }, "definition.computer")[0].message, 'definition.computer.surface is "code" (the agent drives the computer by codemode scripts alone) or "tools" (by its step tools, listed); absent, as "tools"');
  for (const exec of ["no", 0, null]) assert.deepEqual(issues({ kind: "phone", provider: "x", exec }), [["definition.computer.exec", "wrong_type"]], JSON.stringify(exec));
  assert.equal(computerIssues({ kind: "phone", provider: "x", exec: "no" }, "definition.computer")[0].message, "definition.computer.exec is false (the agent gets no shell and starts no program on its computer) or true (as absent)");
  for (const kind of ["sandbox", "browser"]) {
    assert.deepEqual(issues({ kind, provider: "x", surface: "code" }), [["definition.computer", "not_allowed"]], kind);
    assert.deepEqual(issues({ kind, provider: "x", exec: false }), [["definition.computer", "not_allowed"]], kind);
  }
  assert.equal(computerIssues({ kind: "sandbox", provider: "x", exec: false }, "definition.computer")[0].message, "only a desktop or phone computer takes a exec, not a sandbox one");
  assert.deepEqual(issues({ kind: "none", surface: "tools" }), [["definition.computer", "not_allowed"]]);
});

/** This process's PATH set to `path` while `run` runs: the server reads its PATH for ffmpeg as it checks a save. */
async function withPath(path, run) {
  const was = process.env.PATH;
  process.env.PATH = path;
  try {
    return await run();
  } finally {
    process.env.PATH = was;
  }
}
/** A folder on PATH whose ffmpeg is a stand-in: the save asks only that the command is there. */
function ffmpegBin() {
  const bin = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-ffmpeg-bin-"));
  writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\n");
  chmodSync(join(bin, "ffmpeg"), 0o755);
  return bin;
}

test("a desktop's, a phone's or a browser's record is a boolean, true only where the server has ffmpeg (refused in words without it); a sandbox doesn't take it", async () => {
  const issues = (value) => computerIssues(value, "definition.computer").map((issue) => [issue.field, issue.reason]);
  const bin = ffmpegBin();
  try {
    await withPath(bin, () => {
      for (const kind of ["desktop", "phone", "browser"]) {
        assert.deepEqual(issues({ kind, provider: "x", record: true }), [], kind);
        assert.deepEqual(issues({ kind, provider: "x", record: false }), [], kind);
      }
      for (const record of ["yes", 1, null]) assert.deepEqual(issues({ kind: "desktop", provider: "x", record }), [["definition.computer.record", "wrong_type"]], JSON.stringify(record));
      assert.deepEqual(issues({ kind: "sandbox", provider: "x", record: true }), [["definition.computer", "not_allowed"]]);
    });
    await withPath("", () => {
      const [refusal, ...rest] = computerIssues({ kind: "phone", provider: "x", record: true }, "definition.computer");
      assert.deepEqual(rest, []);
      assert.deepEqual([refusal.field, refusal.reason], ["definition.computer.record", "not_allowed"]);
      assert.equal(refusal.message, "definition.computer.record needs ffmpeg, which records the video: ffmpeg isn't installed on this server (no ffmpeg command on PATH)");
      assert.equal(refusal.fix, "Install ffmpeg on this server's PATH (Debian: apt install ffmpeg), or remove definition.computer.record.");
      assert.deepEqual(issues({ kind: "phone", provider: "x", record: false }), [], "record: false asks nothing of the server");
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("through the API: a desktop's record is saved and shown with its computer where the server has ffmpeg; without ffmpeg it is 422, in words", async (t) => {
  const { api } = await serve(t);
  const bin = ffmpegBin();
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const missing = await withPath("", () => api("POST", "/agents", agent("rec", { computers: [{ kind: "desktop", provider: "e2b", record: true }] })));
  assert.equal(missing.status, 422, JSON.stringify(missing.body));
  assert.deepEqual(missing.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.computers[0].record", "not_allowed", "definition.computers[0].record needs ffmpeg, which records the video: ffmpeg isn't installed on this server (no ffmpeg command on PATH)"]]);
  const made = await withPath(`${bin}:${process.env.PATH}`, () => api("POST", "/agents", agent("rec", { computers: [{ kind: "desktop", provider: "e2b", record: true }] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computers, [{ kind: "desktop", provider: "e2b", record: true }]);
  assert.deepEqual((await api("GET", "/agents/rec")).body.definition.computers, [{ kind: "desktop", provider: "e2b", record: true }]);
  const off = await withPath("", () => api("POST", "/agents", agent("off", { computers: [{ kind: "phone", provider: "phone-harness", record: false }] })));
  assert.equal(off.status, 201, `record: false needs no ffmpeg: ${JSON.stringify(off.body)}`);
});

test("through the API: a desktop's surface and exec are saved and shown with its computer; on a sandbox they are 422", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("ui", { computers: [{ kind: "desktop", provider: "e2b", surface: "tools", exec: false }] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computers, [{ kind: "desktop", provider: "e2b", surface: "tools", exec: false }]);
  assert.deepEqual((await api("GET", "/agents/ui")).body.definition.computers, [{ kind: "desktop", provider: "e2b", surface: "tools", exec: false }]);
  const box = await api("POST", "/agents", agent("box", { computers: [{ kind: "sandbox", provider: "docker", surface: "code" }] }));
  assert.equal(box.status, 422, JSON.stringify(box.body));
  assert.deepEqual(box.body.error.fields.map((f) => [f.field, f.reason]), [["definition.computers[0]", "not_allowed"]]);
});

test("through the API: a sandbox's gpu is saved and shown with its computer; on a desktop it is 422", async (t) => {
  const { api } = await serve(t);
  const gpu = await api("POST", "/agents", agent("gpu", { computers: [{ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }] }));
  assert.equal(gpu.status, 201, JSON.stringify(gpu.body));
  assert.deepEqual([gpu.body.definition.computers, gpu.body.definition.place], [[{ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }], { mode: "sandbox", box: "daytona" }]);
  assert.deepEqual((await api("GET", "/agents/gpu")).body.definition.computers[0].gpu, { type: "H100", count: 2 });
  const desk = await api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b", gpu: { type: "H100", count: 1 } }] }));
  assert.equal(desk.status, 422, JSON.stringify(desk.body));
  assert.deepEqual(desk.body.error.fields.map((f) => [f.field, f.reason]), [["definition.computers[0]", "not_allowed"]]);
});

test("through the API: a computer saved shows with its place, a place saved shows its computer, both must agree, and an edit naming neither keeps it", async (t) => {
  const { api } = await serve(t);
  const desk = await api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }));
  assert.equal(desk.status, 201, JSON.stringify(desk.body));
  assert.deepEqual([desk.body.definition.computers, desk.body.definition.place], [[{ kind: "desktop", provider: "e2b" }], { mode: "runner" }]);
  const boxed = await api("POST", "/agents", agent("boxed", { place: { mode: "sandbox", box: "daytona" } }));
  assert.equal(boxed.status, 201, JSON.stringify(boxed.body));
  assert.deepEqual([boxed.body.definition.computers, boxed.body.definition.place], [[{ kind: "sandbox", provider: "daytona" }], { mode: "sandbox", box: "daytona" }]);
  const both = await api("POST", "/agents", agent("both", { computers: [{ kind: "phone", provider: "phone-harness" }], place: { mode: "sandbox", box: "docker" } }));
  assert.equal(both.status, 422, JSON.stringify(both.body));
  assert.deepEqual(both.body.error.fields.map((f) => [f.field, f.reason]), [["definition.place", "invalid"]]);
  // An edit that names neither keeps the computer; one that names a place sets the computer with it.
  const kept = await api("PUT", "/agents/desk/definition", agent("desk", { version: 2, instructions: "Answer briefly." }));
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual(kept.body.definition.computers, [{ kind: "desktop", provider: "e2b" }]);
  // An image is kept as named, and read back with the computer.
  const imaged = await api("POST", "/agents", agent("win", { computers: [{ kind: "desktop", provider: "orgo", image: "windows" }] }));
  assert.equal(imaged.status, 201, JSON.stringify(imaged.body));
  assert.deepEqual((await api("GET", "/agents/win")).body.definition.computers, [{ kind: "desktop", provider: "orgo", image: "windows" }]);
  // Orgo's Windows desktop is parked: its run is refused at its start in words saying so, naming what Orgo offers.
  const parked = await api("POST", "/agents/win/runs", { input: { content: "Open Notepad." } });
  assert.equal(parked.status, 409, JSON.stringify(parked.body));
  const parkedField = parked.body.error.fields.find((one) => one.field === "definition.computers");
  assert.match(parkedField?.message ?? "", /^Orgo's Windows desktops are parked for now: Orgo offers Linux desktops, so this agent's "windows" desktop is parked\. It offers the desktop image linux: pick one/, JSON.stringify(parked.body));
  // An image Orgo does not offer saves, and its run is refused at its start in words naming the ones it does.
  const beos = await api("POST", "/agents", agent("beos", { computers: [{ kind: "desktop", provider: "orgo", image: "beos" }] }));
  assert.equal(beos.status, 201, JSON.stringify(beos.body));
  const warned = (beos.body.warnings ?? []).find((one) => one.field === "definition.computers");
  assert.match(warned?.message ?? "", /^Orgo has no desktop image "beos"\. It offers the desktop image linux/, JSON.stringify(beos.body));
  const run = await api("POST", "/agents/beos/runs", { input: { content: "Open Notepad." } });
  assert.equal(run.status, 409, JSON.stringify(run.body));
  const field = run.body.error.fields.find((one) => one.field === "definition.computers");
  assert.match(field?.message ?? "", /^Orgo has no desktop image "beos"\. It offers the desktop image linux: pick one/, JSON.stringify(run.body));
  const moved = await api("PUT", "/agents/desk/definition", agent("desk", { version: 3, place: { mode: "runner" } }));
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.definition.computers, moved.body.definition.place], [[], { mode: "runner" }]);
});

test("a revise naming only place replaces the computers the old one said; only computers replaces the place; both must agree only when one revise names both", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("swap", { place: { mode: "runner" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computers, []);
  // (a) Only place: the new computer is the new place's, never the stored one carried beside it.
  const placed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 2, place: { mode: "sandbox", box: "docker" } }));
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  assert.deepEqual([placed.body.definition.computers, placed.body.definition.place], [[computerOfPlace({ mode: "sandbox", box: "docker" })], { mode: "sandbox", box: "docker" }]);
  // (b) Only computers: the place is its run's computer's view.
  const computed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 3, computers: [{ kind: "phone", provider: "phone-harness" }] }));
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  assert.deepEqual([computed.body.definition.computers, computed.body.definition.place], [[{ kind: "phone", provider: "phone-harness" }], placeOfComputer({ kind: "phone", provider: "phone-harness" })]);
  // (c) Both, agreeing: one setting.
  const agreed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 4, computers: [{ kind: "sandbox", provider: "docker" }], place: { mode: "sandbox", box: "docker" } }));
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  assert.deepEqual([agreed.body.definition.computers, agreed.body.definition.place], [[{ kind: "sandbox", provider: "docker" }], { mode: "sandbox", box: "docker" }]);
  // (d) Both, disagreeing, in one revise: 422 on definition.place, in these words; nothing changes.
  const two = await api("PUT", "/agents/swap/definition", agent("swap", { version: 5, computers: [{ kind: "desktop", provider: "e2b" }], place: { mode: "sandbox", box: "docker" } }));
  assert.equal(two.status, 422, JSON.stringify(two.body));
  assert.deepEqual(two.body.error.fields.map((f) => [f.field, f.message]), [["definition.place", "computers and place say two settings: give one (place is the run's computer's v2 view)"]]);
  assert.deepEqual((await api("GET", "/agents/swap")).body.definition.computers, [{ kind: "sandbox", provider: "docker" }]);
});

test("an edit naming tool_settings and not computers is checked with the computers it keeps: a browser provider beside a kept browser entry is 422, nothing written", async (t) => {
  const { api } = await serve(t);
  const both = [{ kind: "sandbox", provider: "docker" }, { kind: "browser", provider: "kernel" }];
  assert.equal((await api("POST", "/agents", agent("both", { computers: both }))).status, 201);
  const before = (await api("GET", "/agents/both")).body.revision;
  const edit = await api("PUT", "/agents/both/definition", { definition: { instructions: "Answer again.", tool_settings: { browser: { provider: "browserbase" } } } });
  assert.equal(edit.status, 422, JSON.stringify(edit.body));
  assert.deepEqual(edit.body.error.fields.map((one) => one.field), ["definition.computers[1].provider"]);
  assert.equal((await api("GET", "/agents/both")).body.revision, before, "nothing written");
  const fine = await api("PUT", "/agents/both/definition", { definition: { instructions: "Answer again.", tool_settings: { bash: { permission: "ask" } } } });
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
  assert.deepEqual(fine.body.definition.computers, both, "the kept computers, carried");
});

test("the janitor never reads a revision kept with computer as wanting no computer: its persistent machine is kept", async (t) => {
  const { store } = await serve(t);
  await store.agents.create({ id: "desk", name: "desk" }, { id: "desk-1", kind: "agentic", body: { instructions: "Answer.", skills: {}, tools: [], computer: { kind: "desktop", provider: "orgo", persistent: true }, place: { mode: "runner" } } });
  await store.agents.create({ id: "plain", name: "plain" }, { id: "plain-1", kind: "agentic", body: { instructions: "Answer.", skills: {}, tools: [], computers: [{ kind: "sandbox", provider: "docker" }], place: { mode: "sandbox", box: "docker" } } });
  assert.equal(await wantsOn(store, "desk", "orgo"), true, "unread: kept");
  assert.equal(await wantsComputer(store, "desk", { provider: "orgo" }), true, "unread: kept");
  assert.equal(await wantsOn(store, "plain", "docker"), false, "a setting read as not persistent wants none");
});
