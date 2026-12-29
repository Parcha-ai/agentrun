import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, client, scratch, serve } from "./support.mjs";
import { base, grants, k151, lab, other, board, second, sensor, thermometer, workspace } from "./device-support.mjs";

test("independent reservations pair in any order, with exact workspace lookup and retirement", async (t) => {
  const { owner, issue, status, enroll, revoke } = await lab(t);
  for (const record of [second, other, sensor, board]) {
    await enroll(record);
    assert.deepEqual((await status(record)).body, { provider: record.computer, online: false });
  }
  assert.equal((await owner("GET", base)).status, 404);
  assert.equal((await owner("GET", base + "?provider=" + board.computer + "&provider=" + sensor.computer)).status, 404);
  assert.deepEqual((await owner("GET", base, undefined, { "agentrun-workspace": other.workspace })).body,
    { provider: other.computer, online: false });
  for (const method of [status, issue, revoke]) assert.equal((await method({ ...other, workspace })).status, 404);
  assert.equal((await revoke(sensor)).status, 204);
  assert.equal((await issue(sensor)).status, 409);
  const retired = await status(sensor);
  assert.equal(retired.status, 404);
  assert.deepEqual(retired.body.error.details, { reason: "reservation_retired", provider: sensor.computer });
  assert.equal((await status({ ...sensor, workspace: other.workspace })).body.error.details, undefined);
  for (const live of grants.filter((g) => g !== sensor)) assert.equal((await status(live)).status, 200);
});

test("only the exact reserved sensor can pair and its bearer never grants a computer", async (t) => {
  const { issue, pair, driver, owner } = await lab(t);
  const { code } = (await issue(sensor)).body;
  for (const hello of [k151, { ...thermometer, groups: ["events", "wasm"] }, { ...thermometer, version: "0.3.1" },
    { ...thermometer, features: { ...thermometer.features, "wasm.named": true } }, { ...thermometer, extra: true },
    { ...thermometer, device: { ...thermometer.device, model: "StackChan K151" } }]) {
    assert.ok([404, 422].includes((await pair(code, hello)).status));
  }
  const attempts = await Promise.all([pair(code, thermometer), pair(code, thermometer)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [201, 404]);
  const { token } = attempts.find((r) => r.status === 201).body;
  const lookup = base + "?provider=" + sensor.computer;
  assert.equal((await owner("GET", lookup)).status, 200);
  assert.equal((await driver("GET", lookup, undefined, {
    "agentrun-workspace": workspace, authorization: "Bearer " + token,
  })).status, 400);
  const save = await owner("POST", "/agents", agent("readings", {
    computer: { kind: "embedded", provider: sensor.computer }, tool_settings: { embedded: { permission: "allow" } },
  }));
  assert.equal(save.status, 422);
});

test("invalid or ambiguous operator input disables every reservation, and grant lists stay out of runs", async () => {
  const { embeddedGrantsFrom } = await import("../dist/workspace/embedded-grant.js");
  const { runEnv } = await import("../dist/runner/run-env.js");
  const name = "AGENTRUN_EMBEDDED_GRANTS";
  const value = JSON.stringify(grants);
  assert.equal(runEnv({ [name]: value })[name], undefined);
  assert.deepEqual(embeddedGrantsFrom({ [name]: value }), grants);
  assert.equal(embeddedGrantsFrom({ [name]: value, AGENTRUN_EMBEDDED_GRANT: "" }), undefined);
  const sixteen = Array.from("abcdefghijkmnpqr", (c) => ({ ...sensor, computer: "cmp-" + c.repeat(16) }));
  assert.deepEqual(embeddedGrantsFrom({ [name]: JSON.stringify(sixteen) }), sixteen);
  for (const bad of [[], [null], sensor, [sensor, { ...sensor, workspace: other.workspace }], [...sixteen, { ...sensor, computer: "cmp-ssssssssssssssss" }],
    ...[{ profile: "other" }, { profile: undefined }, { workspace: "*" }, { computer: "cmp-0000000000000000" },
      { unexpected: 1 }].map((patch) => [board, { ...sensor, ...patch }])]) {
    assert.equal(embeddedGrantsFrom({ [name]: JSON.stringify(bad) }), undefined);
  }
  for (const raw of ["", "[", value.replace("{", '{"profile":"thermometer.v1",'), value.replace("{", '{"work\\u0073pace":"another",')]) {
    assert.equal(embeddedGrantsFrom({ [name]: raw }), undefined);
  }
});

test("reassigning a workspace or profile cannot move a pending code or a paired device", async (t) => {
  const data = await scratch(t);
  let code;
  await t.test("original grants", async (t) => {
    const { issue, enroll } = await lab(t, { data });
    await enroll(second);
    code = (await issue(sensor)).body.code;
  });
  for (const patch of [{ workspace: other.workspace }, { profile: "board.v1" }]) {
    await t.test("changed " + Object.keys(patch)[0], async (t) => {
      const moved = { ...second, ...(patch.profile ? { profile: sensor.profile } : patch) };
      const { pair, status, revoke } = await lab(t, { data }, [moved, { ...sensor, ...patch }]);
      assert.equal((await pair(code, patch.profile ? k151 : thermometer)).status, 404);
      assert.equal((await status(moved)).status, 404);
      assert.equal((await revoke(moved)).status, 404);
    });
  }
});

test("a Linux thermometer bridge can enroll with events alone, never as an action computer", async (t) => {
  const { issue, owner, pair } = await lab(t);
  const { code } = (await issue(sensor)).body;
  const bridge = { ...thermometer, os: "linux", arch: "x64" };
  for (const changed of [{ arch: "xtensa" }, { arch: "amd64" }, { os: "esp-idf" }, { os: "android" },
    { kind: "desktop" }, { groups: ["wasm"] }, { groups: ["events", "exec"] }]) {
    assert.equal((await pair(code, { ...bridge, ...changed })).status, 422);
  }
  const accepted = await pair(code, bridge);
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.computer, sensor.computer);
  const action = await owner("POST", "/agents", agent("bridge", {
    computer: { kind: "embedded", provider: sensor.computer }, tool_settings: { embedded: { permission: "allow" } },
  }));
  assert.equal(action.status, 422);
});

test("ordinary pairing refuses a sensor without consuming the computer code", async (t) => {
  const local = await serve(t, { runner: false });
  const driver = client(local.baseUrl);
  const issued = await local.api("POST", "/computers/pairings", {});
  assert.equal(issued.status, 201);
  const pair = (hello) => driver("POST", "/computers/pair", { code: issued.body.code, name: "Fixture", hello });
  assert.equal((await pair(thermometer)).status, 422);
  assert.equal((await pair({ ...thermometer, os: "linux", arch: "arm64" })).status, 422);
  assert.equal((await pair(k151)).status, 201);
});
