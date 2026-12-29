import assert from "node:assert/strict";
import test from "node:test";
import { defineProvider } from "../dist/descriptor.js";
import { DAYTONA } from "../dist/descriptors/daytona.js";
import { entryOf } from "../dist/kinds.js";
import { ROUTE_TABLE } from "../dist/route-table.js";
import { routeComputer } from "../dist/route.js";

const cpu = { kind: "linux", groups: ["exec", "files", "processes"], isolation: "container" };
const small = { type: "cpu-2x4", image: "snapshot-small" };
const build = { type: "cpu-4x8", image: "snapshot-build" };
const entry = entryOf(defineProvider({ ...DAYTONA, capabilities: [...DAYTONA.capabilities, { ...cpu, ...small }, { ...cpu, ...build }] }));
const candidates = { providers: [entry], ready: () => undefined };
const options = { maxAgeDays: 14 };
const request = { kind: "sandbox", prefer: "fast" };

test("a Daytona descriptor pins one snapshot to each exact CPU type", () => {
  assert.throws(() => defineProvider({ ...DAYTONA, capabilities: [{ ...cpu, type: small.type }] }), /needs a named image/);
  assert.throws(() => defineProvider({ ...DAYTONA, capabilities: [{ ...cpu, ...small }, { ...cpu, ...build, type: small.type }] }), /two linux configurations have the type/);
});

test("Daytona CPU sizes use only evidence from the selected size and snapshot", () => {
  const defaultRow = ROUTE_TABLE.find((row) => row.provider === "daytona" && row.kind === "sandbox");
  const smallRow = { ...defaultRow, setting: small, bootMs: 1100 };
  const oldBuildRow = { ...defaultRow, setting: { ...build, image: "snapshot-previous" }, bootMs: 1200 };
  const table = [...ROUTE_TABLE, smallRow, oldBuildRow];
  const pick = (ask, rows = table) => routeComputer({ ...request, ...ask }, candidates, rows, options).picks[0];

  assert.equal(pick({}).why, defaultRow);
  assert.equal(pick({ type: "cpu-2x4" }).why, smallRow);
  assert.deepEqual(pick({ type: "cpu-4x8" }), { provider: "daytona", setting: build, unmeasured: true });

  const buildRow = { ...defaultRow, setting: build, bootMs: 1300, conformancePassedAt: undefined };
  const routed = pick({ type: "cpu-4x8" }, [...table, buildRow]);
  assert.equal(routed.why, buildRow);
  assert.match(routed.demoted, /no conformance pass/);
});

test("CPU sizes leave the default sweep and the default GPU offer intact", () => {
  const defaultRow = ROUTE_TABLE.find((row) => row.provider === "daytona" && row.kind === "sandbox");
  const typedRow = { ...defaultRow, setting: small, measuredAt: "2027-01-01T00:00:00Z" };
  const table = [...ROUTE_TABLE, typedRow];
  const route = (ask) => routeComputer({ ...request, ...ask }, candidates, table, options);
  const gpu = { type: "H100", count: 1 };

  assert.equal(route({ gpu }).picks[0]?.why, defaultRow);
  assert.equal(route({ type: small.type, image: build.image }).picks.length, 0);
  assert.match(route({ type: small.type, image: build.image }).skipped[0].reason, /snapshot-small/);
  assert.match(route({ type: small.type, image: small.image, gpu }).skipped[0].reason, /offers no GPU/);
});

test("the shipped table measures Daytona's sized snapshots: a 2 CPU / 4 GB ask reads the daytona-medium row, passed", () => {
  const shipped = { providers: [entryOf(DAYTONA)], ready: () => undefined };
  const route = (ask) => routeComputer({ ...request, ...ask }, shipped, ROUTE_TABLE, options).picks[0];
  const typed = (type) => ROUTE_TABLE.find((row) => row.provider === "daytona" && row.setting?.type === type);

  const medium = route({ cpus: 2, memoryGb: 4 });
  assert.deepEqual(medium.setting, { type: "daytona-medium", image: "daytona-medium" });
  assert.equal(medium.unmeasured, false);
  assert.equal(medium.why, typed("daytona-medium"));
  assert.equal(medium.demoted, undefined);
  for (const type of ["daytona-small", "daytona-medium", "daytona-large"]) {
    const pick = route({ size: type });
    assert.deepEqual([pick.setting, pick.unmeasured, pick.demoted], [{ type, image: type }, false, undefined], type);
    assert.equal(pick.why, typed(type), type);
  }
  assert.equal(route({}).why, ROUTE_TABLE.find((row) => row.provider === "daytona" && row.setting === undefined), "an unsized ask keeps the default row");
});
