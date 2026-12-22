import assert from "node:assert/strict";
import { toCsv } from "../src/csv.mjs";
assert.equal(toCsv([{ id: 1, customer: "Ana", total: 5 }, { id: 2, customer: "Bo", total: 7 }]), "id,customer,total\n1,Ana,5\n2,Bo,7", "every order is exported");
assert.equal(toCsv([{ id: 3, customer: 'Lee, "Jr"', total: 9 }]), 'id,customer,total\n3,"Lee, ""Jr""",9', "commas and quotes are escaped");
