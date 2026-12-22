import assert from "node:assert/strict";
import { total } from "../src/cart.mjs";
assert.equal(total([{ price: 500, qty: 3 }]), 1500, "3 x $5.00 is $15.00");
assert.equal(total([{ price: 1000, qty: 2, discount: 10 }]), 1800, "10% off 2 x $10.00 is $18.00");
assert.equal(total([]), 0, "an empty cart is $0");
