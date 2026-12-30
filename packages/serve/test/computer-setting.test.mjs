// An agent's computer (computer-setting.ts): one setting, `computer: {kind, provider?}`, on its revision, with the v2
// `place` its view one to one where it can say it ({mode: runner} = {kind: none}; {mode: sandbox, box: X} = {kind: sandbox,
// provider: X}). Writing either sets both; both given must agree; an edit that names neither keeps the agent's.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computerIssues, computerOfPlace, MAX_KEEP_MINUTES, placeOfComputer, settingConflict } from "../dist/computer-setting.js";
import { KEEP_MS } from "../dist/workspace/computer-kept.js";
import { agent, serve } from "./support.mjs";

test("the setting and its place map one to one where a place can say it; a desktop, phone or browser reads runner", () => {
  assert.deepEqual(placeOfComputer({ kind: "none" }), { mode: "runner" });
  assert.deepEqual(placeOfComputer({ kind: "sandbox", provider: "daytona" }), { mode: "sandbox", box: "daytona" });
  for (const kind of ["desktop", "phone", "browser"]) assert.deepEqual(placeOfComputer({ kind, provider: "x" }), { mode: "runner" }, kind);
  assert.deepEqual(computerOfPlace({ mode: "runner" }), { kind: "none" });
  assert.deepEqual(computerOfPlace({ mode: "sandbox", box: "docker" }), { kind: "sandbox", provider: "docker" });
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
  assert.deepEqual(settingConflict({ kind: "sandbox", provider: "docker" }, { mode: "sandbox", box: "docker" }, "definition"), []);
  assert.deepEqual(settingConflict({ kind: "sandbox", provider: "modal", image: "python:3.12" }, { mode: "sandbox", box: "modal" }, "definition"), [], "a place says no image, so it can't contradict one");
  assert.deepEqual(settingConflict({ kind: "desktop", provider: "e2b" }, { mode: "sandbox", box: "docker" }, "definition").map((issue) => issue.field), ["definition.place"]);
  assert.deepEqual(settingConflict({ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 1 } }, { mode: "sandbox", box: "daytona" }, "definition"), [], "a place says no GPUs, and agrees");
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
  const missing = await withPath("", () => api("POST", "/agents", agent("rec", { computer: { kind: "desktop", provider: "e2b", record: true } })));
  assert.equal(missing.status, 422, JSON.stringify(missing.body));
  assert.deepEqual(missing.body.error.fields.map((f) => [f.field, f.reason, f.message]), [["definition.computer.record", "not_allowed", "definition.computer.record needs ffmpeg, which records the video: ffmpeg isn't installed on this server (no ffmpeg command on PATH)"]]);
  const made = await withPath(`${bin}:${process.env.PATH}`, () => api("POST", "/agents", agent("rec", { computer: { kind: "desktop", provider: "e2b", record: true } })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computer, { kind: "desktop", provider: "e2b", record: true });
  assert.deepEqual((await api("GET", "/agents/rec")).body.definition.computer, { kind: "desktop", provider: "e2b", record: true });
  const off = await withPath("", () => api("POST", "/agents", agent("off", { computer: { kind: "phone", provider: "phone-harness", record: false } })));
  assert.equal(off.status, 201, `record: false needs no ffmpeg: ${JSON.stringify(off.body)}`);
});

test("through the API: a desktop's surface and exec are saved and shown with its computer; on a sandbox they are 422", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("ui", { computer: { kind: "desktop", provider: "e2b", surface: "tools", exec: false } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computer, { kind: "desktop", provider: "e2b", surface: "tools", exec: false });
  assert.deepEqual((await api("GET", "/agents/ui")).body.definition.computer, { kind: "desktop", provider: "e2b", surface: "tools", exec: false });
  const box = await api("POST", "/agents", agent("box", { computer: { kind: "sandbox", provider: "docker", surface: "code" } }));
  assert.equal(box.status, 422, JSON.stringify(box.body));
  assert.deepEqual(box.body.error.fields.map((f) => [f.field, f.reason]), [["definition.computer", "not_allowed"]]);
});

test("through the API: a sandbox's gpu is saved and shown with its computer; on a desktop it is 422", async (t) => {
  const { api } = await serve(t);
  const gpu = await api("POST", "/agents", agent("gpu", { computer: { kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } } }));
  assert.equal(gpu.status, 201, JSON.stringify(gpu.body));
  assert.deepEqual([gpu.body.definition.computer, gpu.body.definition.place], [{ kind: "sandbox", provider: "daytona", gpu: { type: "H100", count: 2 } }, { mode: "sandbox", box: "daytona" }]);
  assert.deepEqual((await api("GET", "/agents/gpu")).body.definition.computer.gpu, { type: "H100", count: 2 });
  const desk = await api("POST", "/agents", agent("desk", { computer: { kind: "desktop", provider: "e2b", gpu: { type: "H100", count: 1 } } }));
  assert.equal(desk.status, 422, JSON.stringify(desk.body));
  assert.deepEqual(desk.body.error.fields.map((f) => [f.field, f.reason]), [["definition.computer", "not_allowed"]]);
});

test("through the API: a computer saved shows with its place, a place saved shows its computer, both must agree, and an edit naming neither keeps it", async (t) => {
  const { api } = await serve(t);
  const desk = await api("POST", "/agents", agent("desk", { computer: { kind: "desktop", provider: "e2b" } }));
  assert.equal(desk.status, 201, JSON.stringify(desk.body));
  assert.deepEqual([desk.body.definition.computer, desk.body.definition.place], [{ kind: "desktop", provider: "e2b" }, { mode: "runner" }]);
  const boxed = await api("POST", "/agents", agent("boxed", { place: { mode: "sandbox", box: "daytona" } }));
  assert.equal(boxed.status, 201, JSON.stringify(boxed.body));
  assert.deepEqual([boxed.body.definition.computer, boxed.body.definition.place], [{ kind: "sandbox", provider: "daytona" }, { mode: "sandbox", box: "daytona" }]);
  const both = await api("POST", "/agents", agent("both", { computer: { kind: "phone", provider: "phone-harness" }, place: { mode: "sandbox", box: "docker" } }));
  assert.equal(both.status, 422, JSON.stringify(both.body));
  assert.deepEqual(both.body.error.fields.map((f) => [f.field, f.reason]), [["definition.place", "invalid"]]);
  // An edit that names neither keeps the computer; one that names a place sets the computer with it.
  const kept = await api("PUT", "/agents/desk/definition", agent("desk", { version: 2, instructions: "Answer briefly." }));
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.deepEqual(kept.body.definition.computer, { kind: "desktop", provider: "e2b" });
  // An image is kept as named, and read back with the computer.
  const imaged = await api("POST", "/agents", agent("win", { computer: { kind: "desktop", provider: "orgo", image: "windows" } }));
  assert.equal(imaged.status, 201, JSON.stringify(imaged.body));
  assert.deepEqual((await api("GET", "/agents/win")).body.definition.computer, { kind: "desktop", provider: "orgo", image: "windows" });
  // Orgo's Windows desktop is parked: its run is refused at its start in words saying so, naming what Orgo offers.
  const parked = await api("POST", "/agents/win/runs", { input: { content: "Open Notepad." } });
  assert.equal(parked.status, 409, JSON.stringify(parked.body));
  const parkedField = parked.body.error.fields.find((one) => one.field === "definition.computer");
  assert.match(parkedField?.message ?? "", /^Orgo's Windows desktops are parked for now: Orgo offers Linux desktops, so this agent's "windows" desktop is parked\. It offers the desktop image linux: pick one/, JSON.stringify(parked.body));
  // An image Orgo does not offer saves, and its run is refused at its start in words naming the ones it does.
  const beos = await api("POST", "/agents", agent("beos", { computer: { kind: "desktop", provider: "orgo", image: "beos" } }));
  assert.equal(beos.status, 201, JSON.stringify(beos.body));
  const warned = (beos.body.warnings ?? []).find((one) => one.field === "definition.computer");
  assert.match(warned?.message ?? "", /^Orgo has no desktop image "beos"\. It offers the desktop image linux/, JSON.stringify(beos.body));
  const run = await api("POST", "/agents/beos/runs", { input: { content: "Open Notepad." } });
  assert.equal(run.status, 409, JSON.stringify(run.body));
  const field = run.body.error.fields.find((one) => one.field === "definition.computer");
  assert.match(field?.message ?? "", /^Orgo has no desktop image "beos"\. It offers the desktop image linux: pick one/, JSON.stringify(run.body));
  const moved = await api("PUT", "/agents/desk/definition", agent("desk", { version: 3, place: { mode: "runner" } }));
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.definition.computer, moved.body.definition.place], [{ kind: "none" }, { mode: "runner" }]);
});

test("a revise naming only place replaces the computer the old one said; only computer replaces the place; both must agree only when one revise names both", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("swap", { place: { mode: "runner" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.definition.computer, { kind: "none" });
  // (a) Only place: the new computer is the new place's, never the stored one carried beside it.
  const placed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 2, place: { mode: "sandbox", box: "docker" } }));
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  assert.deepEqual([placed.body.definition.computer, placed.body.definition.place], [computerOfPlace({ mode: "sandbox", box: "docker" }), { mode: "sandbox", box: "docker" }]);
  // (b) Only computer: the place is its view.
  const computed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 3, computer: { kind: "phone", provider: "phone-harness" } }));
  assert.equal(computed.status, 200, JSON.stringify(computed.body));
  assert.deepEqual([computed.body.definition.computer, computed.body.definition.place], [{ kind: "phone", provider: "phone-harness" }, placeOfComputer({ kind: "phone", provider: "phone-harness" })]);
  // (c) Both, agreeing: one setting.
  const agreed = await api("PUT", "/agents/swap/definition", agent("swap", { version: 4, computer: { kind: "sandbox", provider: "docker" }, place: { mode: "sandbox", box: "docker" } }));
  assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
  assert.deepEqual([agreed.body.definition.computer, agreed.body.definition.place], [{ kind: "sandbox", provider: "docker" }, { mode: "sandbox", box: "docker" }]);
  // (d) Both, disagreeing, in one revise: 422 on definition.place, in these words; nothing changes.
  const two = await api("PUT", "/agents/swap/definition", agent("swap", { version: 5, computer: { kind: "desktop", provider: "e2b" }, place: { mode: "sandbox", box: "docker" } }));
  assert.equal(two.status, 422, JSON.stringify(two.body));
  assert.deepEqual(two.body.error.fields.map((f) => [f.field, f.message]), [["definition.place", "computer and place say two settings: give one (place is computer's v2 view)"]]);
  assert.deepEqual((await api("GET", "/agents/swap")).body.definition.computer, { kind: "sandbox", provider: "docker" });
});

test("through the API: a computer with no provider is shown the form that names one, never a computer of another kind", async (t) => {
  const { api } = await serve(t);
  for (const kind of ["browser", "desktop", "sandbox"]) {
    const refused = await api("POST", "/agents", agent(`no-${kind}`, { computer: { kind } }));
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    const [field] = refused.body.error.fields;
    assert.deepEqual([field.field, field.reason], ["definition.computer", "missing"]);
    assert.equal(field.message, `a ${kind} computer names its provider (Settings → Computers lists them): {"kind":"${kind}","provider":"<provider id>"}`);
    assert.equal(field.fix, `Add definition.computer.provider, a ${kind} provider's id.`);
    assert.equal(field.example, undefined, "a placeholder is no value the server takes");
  }
});

test("an embedded computer can be written back with its runner place, never a sandbox", () => {
  const board = { kind: "embedded", provider: "cmp-abcdefghijkmnpqr" };
  assert.deepEqual(placeOfComputer(board), { mode: "runner" });
  assert.deepEqual(settingConflict(board, { mode: "runner" }, "definition"), []);
  assert.equal(settingConflict(board, { mode: "sandbox", box: "docker" }, "definition")[0].field, "definition.place");
});

test("keep_minutes is a whole number of minutes, at most a waiting run's keep, on a sandbox, desktop or phone that is not the agent's own", () => {
  const issues = (value) => computerIssues(value, "definition.computer").map((issue) => [issue.field, issue.reason]);
  assert.equal(MAX_KEEP_MINUTES * 60_000, KEEP_MS);
  for (const kind of ["sandbox", "desktop", "phone"]) for (const keep_minutes of [1, 10]) assert.deepEqual(issues({ kind, provider: "x", keep_minutes }), [], `${kind} ${keep_minutes}`);
  for (const keep_minutes of [0, 11, 1.5, "5"]) assert.deepEqual(issues({ kind: "sandbox", provider: "x", keep_minutes }), [["definition.computer.keep_minutes", "wrong_type"]], JSON.stringify(keep_minutes));
  assert.deepEqual(issues({ kind: "browser", provider: "x", keep_minutes: 5 }), [["definition.computer", "not_allowed"]]);
  assert.deepEqual(issues({ kind: "desktop", provider: "x", persistent: true, keep_minutes: 5 }), [["definition.computer.keep_minutes", "not_allowed"]]);
});

test("through the API: a sandbox's keep_minutes is saved and shown with its computer", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("kept", { computer: { kind: "sandbox", provider: "daytona", keep_minutes: 5 } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual((await api("GET", "/agents/kept")).body.definition.computer, { kind: "sandbox", provider: "daytona", keep_minutes: 5 });
});
