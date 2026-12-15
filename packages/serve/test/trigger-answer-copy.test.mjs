import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createIdempotency } from "../dist/idempotency.js";
import { scratch } from "./support.mjs";

const slot = "/triggers\nfirst";
const location = "/v2/triggers/form";

function references(entry) {
  const { answer } = entry;
  const { body } = answer;
  const { source } = body;
  return { entry, answer, body, source, config: source.config };
}

// A replay can hand a caller the cached body before a schema arrives or a
// trigger disappears. Keep that caller's references across the rewrite.
async function fixture(t, config) {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const keptFile = join(await scratch(t), ".idempotency.json");
  const body = { id: "form", source: { kind: "composio", config } };
  const answer = { status: 201, body, headers: { location } };
  const entry = { at: 1000, fingerprint: "form", answer };
  const idempotency = new Map([[slot, entry]]);
  const cache = createIdempotency({ idempotency, keptFile, fingerprintOf: () => "form" });
  const replay = () => cache.idempotent(
    { headers: { "idempotency-key": "first" } }, "/triggers", { name: "form" },
    () => assert.fail("a cached replay must not create another trigger"),
  );
  const held = references(entry);
  const original = structuredClone(held);
  const earlier = await replay();
  assert.equal(earlier.body, held.body);

  function checkCopy() {
    assert.deepEqual(held, original, "masking changed a retained answer");
    const old = references(entry);
    const current = references(idempotency.get(slot));
    for (const key of Object.keys(held)) {
      assert.equal(old[key], held[key], "replaced the caller's " + key);
      assert.notEqual(current[key], held[key], "reused the caller's " + key);
    }
    assert.equal(earlier.body, held.body);
    assert.deepEqual(earlier.body, original.body);
  }

  async function checkBytes(fileBytes, bodyBytes) {
    assert.equal(await readFile(keptFile, "utf8"), fileBytes);
    const reply = await replay();
    assert.equal(reply.status, 201);
    assert.equal(reply.headers.location, location);
    assert.equal(reply.headers["idempotent-replayed"], "true");
    assert.equal(JSON.stringify(reply.body), bodyBytes);
  }

  return { cache, checkCopy, checkBytes, idempotency };
}

test("a late schema masks a copy of the cached trigger answer", async (t) => {
  const { cache, checkCopy, checkBytes } = await fixture(t, { channel: "news", region: "east" });
  await cache.cachedMasked("form", { sealed_config: ["channel"] });
  checkCopy();
  await checkBytes(
    '{"version":1,"entries":[["/triggers\\nfirst",{"at":1000,"fingerprint":"form","answer":{"status":201,"body":{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","region":"east"},"sealed_config":["channel"]}},"headers":{"location":"/v2/triggers/form"}}}]]}',
    '{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","region":"east"},"sealed_config":["channel"]}}',
  );
});

test("deleting a trigger masks every field on a copy of the cached answer", async (t) => {
  const { cache, checkCopy, checkBytes } = await fixture(t, { channel: "news", region: "east" });
  if (cache.maskCachedGone("form").length) await cache.keep();
  checkCopy();
  await checkBytes(
    '{"version":1,"entries":[["/triggers\\nfirst",{"at":1000,"fingerprint":"form","answer":{"status":201,"body":{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","region":"[sealed]"},"sealed_config":["channel","region"]}},"headers":{"location":"/v2/triggers/form"}}}]]}',
    '{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","region":"[sealed]"},"sealed_config":["channel","region"]}}',
  );
});

test("a late schema matches cached config field names with exact case", async (t) => {
  const { cache, checkBytes, idempotency } = await fixture(t, { channel: "news", Channel: "sports" });
  await cache.cachedMasked("form", { sealed_config: ["channel"] });
  const { config } = references(idempotency.get(slot));
  assert.equal(config.Channel, "sports", "sealing channel must leave Channel unchanged");
  assert.equal(config.channel, "[sealed]");
  await checkBytes(
    '{"version":1,"entries":[["/triggers\\nfirst",{"at":1000,"fingerprint":"form","answer":{"status":201,"body":{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","Channel":"sports"},"sealed_config":["channel"]}},"headers":{"location":"/v2/triggers/form"}}}]]}',
    '{"id":"form","source":{"kind":"composio","config":{"channel":"[sealed]","Channel":"sports"},"sealed_config":["channel"]}}',
  );
});
