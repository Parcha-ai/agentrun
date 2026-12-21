import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { homePath } from "../dist/home-path.js";
import { diskFilePath } from "../dist/workspace-disk-files.js";

const plain = "a path segment must be plain text (NFC, no invisible characters)";
const length = "the path is over 1024 characters, or a segment of it over 255 bytes";
const depth = "a file is written at most 16 directories deep, as deep as the list goes";
const home = (raw, write) => homePath(raw, "sample", write);
const deep = (root, dirs) => root + "/sub".repeat(dirs - 1) + "/notes.md";

function refused(call, status, message, reason) {
  const code = status === 400 ? "invalid_file_path" : "system_file_forbidden";
  const expected = { code, message, retryable: false, request_id: "r" };
  if (reason) expected.details = { reason };
  let caught;
  assert.throws(call, (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, status);
    assert.equal(JSON.stringify(err.body("r")), JSON.stringify({ error: expected }));
    caught = err;
    return true;
  });
  return caught;
}

test("a disk query has already been decoded, a path in the URL is decoded once", () => {
  assert.equal(diskFilePath("desk/%2F", false, { decoded: true }), "desk/%2F");
  for (const path of [home, diskFilePath]) {
    assert.equal(path("desk/%252F", false), "desk/%2F");
    assert.equal(path("desk%2Fnotes%20today", true), "desk/notes today");
    refused(() => path("desk/%", false), 400, "the path is not percent-encoded right");
  }
});

for (const [name, path] of [["home", home], ["disk", diskFilePath]]) {
  test(`${name} requires NFC and rejects invisible characters`, () => {
    assert.equal(path("desk/caf%C3%A9", false), "desk/café");
    const first = refused(() => path("desk/cafe\u0301", false), 400, plain);
    const second = refused(() => path("desk/a\u200bb", true), 400, plain);
    assert.notEqual(first, second);
  });

  test(`${name} counts UTF-16 units for the path and UTF-8 bytes for each name`, () => {
    const limit = ["desk", ...Array(5).fill("x".repeat(200)), "y".repeat(14)].join("/");
    assert.equal(limit.length, 1024);
    assert.equal(path(limit, true), limit);
    const tooLong = refused(() => path(limit + "x", true), 400, length);
    // One astral character counts as two units, even when it fits in its own segment.
    refused(() => path(limit.slice(0, -1) + "😀", false), 400, length);

    const name255 = "é".repeat(127) + "x";
    const manyBytes = ["desk", ...Array(5).fill(name255)].join("/");
    assert.ok(Buffer.byteLength(manyBytes) > 1024);
    assert.equal(path(manyBytes, false), manyBytes);
    const tooWide = refused(() => path("desk/" + name255 + "x", false), 400, length);
    assert.notEqual(tooLong, tooWide);
  });

  test(`${name} limits writes to 16 directories and allows deeper reads`, () => {
    assert.equal(path(deep("desk", 16), true), deep("desk", 16));
    assert.equal(path(deep("desk", 17), false), deep("desk", 17));
    const first = refused(() => path(deep("desk", 17), true), 400, depth);
    const second = refused(() => path(deep("desk", 17), true), 400, depth);
    assert.notEqual(first, second);
  });
}

test("home checks plain text before ownership, and ownership before dot segments", () => {
  const seen = [];
  const read = (raw) => homePath(raw, "sample", false, (name) => {
    seen.push(name);
    return "/v2/agents/sample/learning";
  });
  refused(() => read("learning/a\u200b"), 400, plain);
  assert.deepEqual(seen, []);
  refused(() => read("LeArNiNg/./x"), 403,
    "the server keeps learning/ for itself: read it through /v2/agents/sample/learning", "host_owned");
  assert.deepEqual(seen, ["learning"]);
  refused(() => home("sign-ins/.file", true), 403, "sign-ins/ is written by the server, not through the API", "host_owned");
});

test("each reader explains its own dot names before checking length", () => {
  const raw = "desk/." + "x".repeat(255);
  refused(() => home(raw, false), 403, "a path segment that starts with . is the server's own, not a file of the home");
  refused(() => diskFilePath(raw, false), 403, "a path segment that starts with . is not served here: a dot-name on the workspace disk is its owner's");
});

test("disk write eligibility follows length and precedes depth for writes and removals", () => {
  const raw = deep("wt", 17);
  assert.equal(diskFilePath(raw, false), raw);
  for (const verb of ["written", "removed"]) {
    refused(() => diskFilePath("wt/" + "x".repeat(256), true, { verb }), 400, length);
    refused(() => diskFilePath(raw, true, { verb }), 403,
      `${raw} is not ${verb} through the API: wt/ holds one folder per pane, and each is written by its own pane alone`, "not_written_here");
  }
});
