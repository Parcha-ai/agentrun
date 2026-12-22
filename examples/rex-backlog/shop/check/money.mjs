import assert from "node:assert/strict";
import { price } from "../src/money.mjs";
assert.equal(price(550), "$5.50", "two digits for cents");
assert.equal(price(1200), "$12.00", "whole dollars keep their cents");
assert.equal(price(123456), "$1,234.56", "commas in thousands");
