import assert from "node:assert/strict";
import { test } from "node:test";
import { shop } from "../src/app.mjs";
import { sample } from "../src/sample.mjs";

const open = () => shop({ ...sample(), now: () => Date.parse("2027-01-10") });

test("the home page shows every product", () => {
  const { status, body } = open()({ url: "/" });
  assert.equal(status, 200);
  assert.match(body, /Campfire Mug/);
  assert.match(body, /Espresso Machine/);
});

test("a product has a page of its own", () => {
  assert.match(open()({ url: "/products/campfire-mug" }).body, /Speckled enamel/);
});

test("an address nobody has is a 404", () => {
  assert.equal(open()({ url: "/products/teapot" }).status, 404);
});

test("search finds a product by its name", () => {
  assert.match(open()({ url: "/search?q=Campfire" }).body, /campfire-mug/);
});

test("the API lists the products", () => {
  assert.equal(JSON.parse(open()({ url: "/api/products" }).body).length, 6);
});
