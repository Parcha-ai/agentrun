import assert from "node:assert/strict";
import { test } from "node:test";
import { cartTotal } from "../src/cart.mjs";
import { nextRenewal } from "../src/club.mjs";
import { letters } from "../src/newsletter.mjs";
import { ordersCsv } from "../src/orders.mjs";

test("one mug costs what a mug costs", () => {
  assert.equal(cartTotal([{ product: { price: 1850 }, qty: 1 }]), 1850);
});

test("the club renews a month later", () => {
  assert.equal(nextRenewal("2027-01-12"), "2027-02-12");
});

test("the export starts with its header", () => {
  assert.equal(ordersCsv([]), "id,date,customer,total");
});

test("every reader gets a letter", () => {
  assert.equal(letters([{ email: "a@example.com" }, { email: "b@example.com" }], { subject: "Hi", text: "New mugs" }).length, 2);
});
