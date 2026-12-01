// The hosting cluster's own internal ranges (CLUSTER_INTERNAL_CIDRS) are private to isPrivateAddress, and so to every
// guard built on it, even though they are public address space on paper. The default is GKE's Service range
// (34.118.224.0/20); a value replaces it, a blank one keeps it, and a value that is not a list of CIDRs refuses every
// address. The variable is read at each use. Public addresses outside it are RFC 5737's and Google's resolvers.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFailureError, isPrivateAddress, publicFetch } from "../dist/index.js";

const SERVICE_ADDRESSES = ["34.118.236.253", "34.118.236.217"];
const ENV = "CLUSTER_INTERNAL_CIDRS";

/** Runs `body` with the variable set to `value` (deleted when undefined), restoring it after. */
function withValue(value, body) {
  const before = process.env[ENV];
  if (value === undefined) delete process.env[ENV];
  else process.env[ENV] = value;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env[ENV];
    else process.env[ENV] = before;
  }
}

test("by default the cluster's Service range is private, in every form an address can carry it, and its neighbours are not", () => {
  withValue(undefined, () => {
    for (const ip of SERVICE_ADDRESSES) assert.equal(isPrivateAddress(ip), true, ip);
    assert.equal(isPrivateAddress("34.118.224.0"), true, "the range's first address");
    assert.equal(isPrivateAddress("34.118.239.255"), true, "the range's last address");
    assert.equal(isPrivateAddress("::ffff:34.118.236.253"), true, "IPv4-mapped");
    assert.equal(isPrivateAddress("2002:2276:ecfd::"), true, "6to4 carrying 34.118.236.253");
    for (const ip of ["34.118.223.255", "34.118.240.1", "8.8.8.8"]) assert.equal(isPrivateAddress(ip), false, ip);
  });
});

test("a name resolving into the Service range is refused by publicFetch and never dialled", async () => {
  const before = process.env[ENV];
  delete process.env[ENV];
  try {
    const dialled = [];
    const lookup = async () => ["34.118.236.253"];
    const fetchImpl = async (url) => (dialled.push(url.href), new Response("never", { status: 200 }));
    await assert.rejects(
      publicFetch("http://kubernetes.default.svc.cluster.example/", { lookup, fetchImpl }),
      (error) => error instanceof BrowserFailureError && error.failure.code === "refused" && /is not a public host$/.test(error.message),
    );
    assert.deepEqual(dialled, []);
  } finally {
    if (before !== undefined) process.env[ENV] = before;
  }
});

test("a value replaces the default; a blank value keeps it; it is read at each use", () => {
  withValue(" 8.8.8.0/24 , 2001:4860::/32 ", () => {
    assert.equal(isPrivateAddress("8.8.8.8"), true);
    assert.equal(isPrivateAddress("2001:4860:4860::8888"), true);
    assert.equal(isPrivateAddress("::ffff:8.8.8.8"), true, "IPv4-mapped into a listed range");
    for (const ip of SERVICE_ADDRESSES) assert.equal(isPrivateAddress(ip), false, `${ip}: the default is replaced`);
    assert.equal(isPrivateAddress("1.1.1.1"), false);
  });
  withValue("8.8.4.4", () => {
    assert.equal(isPrivateAddress("8.8.4.4"), true, "an address alone is one host");
    assert.equal(isPrivateAddress("8.8.4.5"), false);
  });
  for (const blank of ["", "   "]) {
    withValue(blank, () => {
      for (const ip of SERVICE_ADDRESSES) assert.equal(isPrivateAddress(ip), true, `${JSON.stringify(blank)}: ${ip}`);
    });
  }
});

test("a value that is not a list of CIDRs refuses every address instead of opening one", () => {
  for (const value of ["34.118.224.0/20,not-a-range", "34.118.236.1/20", "34.118.224.0/33", "2001:4860::1/32", "34.118.224.0/20/1", "/20", ",", " , ,"]) {
    withValue(value, () => {
      for (const ip of ["8.8.8.8", "2606:4700:4700::1111", ...SERVICE_ADDRESSES]) assert.equal(isPrivateAddress(ip), true, `${value}: ${ip}`);
    });
  }
  // Fixed, the setting holds again.
  withValue("34.118.224.0/20", () => assert.equal(isPrivateAddress("8.8.8.8"), false));
});
