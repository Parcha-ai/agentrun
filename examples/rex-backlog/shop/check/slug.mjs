import assert from "node:assert/strict";
import { slug } from "../src/slug.mjs";
assert.equal(slug("Tea & Biscuits!"), "tea-biscuits", "one dash between words, none at the ends");
assert.equal(slug("Crème Brûlée"), "creme-brulee", "accents become plain letters");
