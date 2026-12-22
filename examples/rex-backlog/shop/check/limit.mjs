import assert from "node:assert/strict";
import { limiter } from "../src/limit.mjs";
let time = 0;
const hit = limiter({ max: 2, windowMs: 1000, now: () => time });
assert.deepEqual([hit("a").status, hit("a").status], [200, 200], "the first two pass");
assert.deepEqual(hit("a"), { status: 429, retryAfter: 1 }, "the third is a 429 with retryAfter, not a crash");
assert.equal(hit("b").status, 200, "another key has its own count");
time = 1001;
assert.equal(hit("a").status, 200, "the window passes");
