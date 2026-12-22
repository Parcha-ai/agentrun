import assert from "node:assert/strict";
import { search } from "../src/search.mjs";
const all = [{ name: "Café Crème" }, { name: "Jalapeño Jam" }, { name: "Tea" }];
assert.deepEqual(search(all, "cafe").map((p) => p.name), ["Café Crème"], "cafe finds Café");
assert.deepEqual(search(all, " JALAPENO ").map((p) => p.name), ["Jalapeño Jam"], "case and spaces do not matter");
assert.deepEqual(search(all, "zzz"), [], "nothing found is an empty list");
