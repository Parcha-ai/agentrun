import assert from "node:assert/strict";
import { proPrice } from "../src/plans.mjs";
assert.equal(proPrice({ since: 2027 }), 12, "someone who joins in 2027 pays $12");
assert.ok([9, 12].includes(proPrice({ since: 2024 })), "a current customer pays $9 or $12, as the person decided");
