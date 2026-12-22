import assert from "node:assert/strict";
import { recipients } from "../src/mail.mjs";
const list = [{ email: "Ana@shop.test" }, { email: "ana@shop.test " }, { email: "bo@shop.test", unsubscribed: true }, { email: "cy@shop.test" }];
assert.deepEqual(recipients(list), ["ana@shop.test", "cy@shop.test"], "one email a person, none to someone who unsubscribed");
