import assert from "node:assert/strict";
import { test } from "node:test";
import { nextCursor, pageOf } from "../dist/http-list-params.js";

const page = (cursor) => pageOf(new URL(`https://example.org/v2/runs?cursor=${cursor}`));

for (const cursor of ["!!!", "IA", "MHgxMA", "MWUx", Buffer.from("9007199254740992").toString("base64url")]) {
  test(`cursor=${cursor} fails with 400 because it does not decode to a safe decimal offset`, () => {
    assert.throws(() => page(cursor), { status: 400, code: "bad_request", message: "cursor is not one this server gave" });
  });
}

test("an empty cursor starts at the first page", () => {
  assert.equal(page("").offset, 0);
});

test("server cursors round-trip through the largest safe offset", () => {
  for (const offset of [0, 10, 16, Number.MAX_SAFE_INTEGER]) {
    assert.equal(page(nextCursor(offset, offset + 1)).offset, offset);
  }
});
