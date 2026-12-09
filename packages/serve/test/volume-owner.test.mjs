// A named volume's name at its provider is its owner's (volume-owner.ts): the owner's stable tag before the name, a
// name every provider here takes, never a workspace's own name.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { VOLUME_NAME } from "@parcha/agentrun-computer";

const { MAX_ASKED_NAME, ownedVolumes, ownerTag, providerVolumeName } = await import("../dist/volume-owner.js");

test("two names never share a volume: a 63-character name is refused (47 at most), and the name its old cut made (its first 38 characters, a dash, 8 hex) is a name of its own, mapped to itself", () => {
  const long = "v".repeat(63);
  const cutForm = `${"v".repeat(38)}-${createHash("sha256").update(long).digest("hex").slice(0, 8)}`;
  assert.equal(MAX_ASKED_NAME, 47, "63, less ar-, the 12-hex tag and its dash");
  assert.equal(providerVolumeName("tenant-a", cutForm), `ar-${ownerTag("tenant-a")}-${cutForm}`, "the short name, kept whole");
  assert.throws(() => providerVolumeName("tenant-a", long), /47 at most/, "the long one is never named at the provider: the API refuses it first");
  assert.throws(() => providerVolumeName("tenant-a", "v".repeat(48)), /47 at most/);
});

test("an owner's volume name at the provider: its tag, then the name; two owners' same name are two names; the longest name a caller gives is the longest a provider takes", () => {
  const server = providerVolumeName(null, "shared-cache");
  const a = providerVolumeName("tenant-a", "shared-cache");
  const b = providerVolumeName("tenant-b", "shared-cache");
  assert.equal(new Set([server, a, b]).size, 3, "the server's own and each workspace's apart");
  assert.equal(a, `ar-${ownerTag("tenant-a")}-shared-cache`);
  assert.match(ownerTag("tenant-a"), /^[0-9a-f]{12}$/);
  assert.equal(providerVolumeName("tenant-a", "shared-cache"), a, "the same owner and name, the same name every time");
  for (const name of [server, a, b]) assert.doesNotMatch(name, /tenant/, "no workspace's own name in it");
  // A workspace named like the server's own sentinel is still another owner.
  assert.notEqual(providerVolumeName("server", "x"), providerVolumeName(null, "x"));

  const longest = providerVolumeName("tenant-a", "v".repeat(MAX_ASKED_NAME));
  assert.equal(longest.length, 63, "the longest name a caller gives, kept whole, is the longest a provider takes");
  assert.match(longest, VOLUME_NAME, "a name a provider takes");
  assert.deepEqual(ownedVolumes({ "/data": "shared-cache", "/models": "weights" }, "tenant-a"), { "/data": a, "/models": providerVolumeName("tenant-a", "weights") });
});
