import assert from "node:assert/strict";
import { nextInvoice } from "../src/dates.mjs";
assert.equal(nextInvoice("2026-03-15"), "2026-04-15", "an ordinary month");
assert.equal(nextInvoice("2026-01-31"), "2026-02-28", "31 January is followed by 28 February");
assert.equal(nextInvoice("2026-12-31"), "2027-01-31", "over the new year");
