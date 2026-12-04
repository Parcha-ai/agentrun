// What the manifest promises a caller who installs the package alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("pi-browser is an optional peer from 0.1.0-beta.118, its first release whose publicFetch asks beforeRedirect", () => {
  // An admission's redirect check (WebConfig.admit) rides on the guard's beforeRedirect; an older pi-browser ignores it,
  // so a redirect to another host would go unadmitted. Optional: a caller may pass a guard of its own.
  assert.equal(pkg.peerDependencies?.["@parcha/pi-browser"], ">=0.1.0-beta.118");
  assert.deepEqual(pkg.peerDependenciesMeta?.["@parcha/pi-browser"], { optional: true });
});
