// A pane's box runs in its workspace disk's region (decision 1b, met by construction, not by placement code): the Archil
// box provider's one region setting, archilRegion, has one source in serve, archilProviderSettings
// (archil-settings.ts), which names the server's Archil region, the region of the account key every disk is made with.
// So an Archil box is in the disk's region, or, in a region with no serverless exec, the provider is given no region and
// is not set up at all (its descriptor requires one): no Archil box ever runs in another region than its disk's. A far
// box was measured 3 to 10 times slower on a whole-tree rg (301-449 s against 45-105 s), so these tests pin that.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";

const { archilProviderSettings, withArchilRegion, noExecRegionOf } = await import("../dist/archil-settings.js");

const SRC = new URL("../src/", import.meta.url).pathname;
const sources = (dir = SRC) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []));

test("(a) where the region runs exec, the Archil provider is handed exactly the server's Archil region, over any region given", () => {
  for (const region of ["aws-us-east-1", "aws-us-west-2", "aws-eu-west-1"]) {
    assert.equal(noExecRegionOf({ region }), undefined, `${region} runs exec`);
    assert.deepEqual(archilProviderSettings({ region }), { archilRegion: region });
    assert.deepEqual(withArchilRegion({ archilRegion: "aws-eu-west-1", other: "kept" }, { region }), { archilRegion: region, other: "kept" }, "the disk's region wins over a region given beside it");
  }
});

test("(b) where the region runs no exec, the Archil provider is handed no region, and with none it is not set up", () => {
  const region = "gcp-us-central1";
  assert.equal(noExecRegionOf({ region }), region);
  assert.deepEqual(archilProviderSettings({ region }), {});
  assert.deepEqual(archilProviderSettings(undefined), {}, "Mode 1: none");
  const setting = PROVIDERS.find((one) => one.id === "archil")?.settings?.find((one) => one.option === "region");
  assert.equal(setting?.name, "archilRegion");
  assert.equal(setting?.required, true, "a provider with no region is not set up: no Archil box in another region");
});

test("archilProviderSettings is the one source of archilRegion in serve, and a pane's claim puts it last, over the deps' settings", () => {
  const naming = sources().filter((file) => /\barchilRegion\b/.test(readFileSync(file, "utf8")));
  assert.deepEqual(naming.map((file) => file.slice(SRC.length)), ["archil-settings.ts"]);
  const pane = readFileSync(join(SRC, "runner/pane-loop.ts"), "utf8");
  assert.match(pane, /settings: \{ \.\.\.host\.computerDeps\?\.settings, \.\.\.archilProviderSettings\(archilSettings\) \}/);
});
