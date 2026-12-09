// A named volume's name at its provider is its owner's (volume-owner.ts): the owner's stable tag before the name, a
// name every provider here takes, never a workspace's own name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VOLUME_NAME } from "@parcha/agentrun-computer";

const { ownedVolumes, ownerTag, providerVolumeName } = await import("../dist/volume-owner.js");

test("an owner's volume name at the provider: its tag, then the name; two owners' same name are two names; a long name keeps to 63 characters, still its own", () => {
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

  const longest = "v".repeat(63);
  const cut = providerVolumeName("tenant-a", longest);
  assert.equal(cut.length, 63);
  assert.match(cut, VOLUME_NAME, "a name a provider takes");
  assert.notEqual(providerVolumeName("tenant-a", `${"v".repeat(62)}w`), cut, "two long names that share their start stay two");
  assert.equal(providerVolumeName("tenant-a", "v".repeat(47)).length, 63, "the longest name kept whole");
  assert.deepEqual(ownedVolumes({ "/data": "shared-cache", "/models": "weights" }, "tenant-a"), { "/data": a, "/models": providerVolumeName("tenant-a", "weights") });
});
