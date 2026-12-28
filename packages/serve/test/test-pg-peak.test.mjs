// The count of the test database's connections by file (scripts/test-pg-peak.mjs), which `npm run test:pg` ends its log with.
import assert from "node:assert/strict";
import { test } from "node:test";
import { byFile, countConnections, kindsOf, tagOf } from "../scripts/test-pg-peak.mjs";

test("a store's connections are counted to the file whose tag their schema carries, any other to 'other', most first", () => {
  const schema = `t_${tagOf("test/b.test.mjs")}_4711_1`;
  const rows = [{ name: `agentrun-store:${schema}`, n: 3 }, { name: `agentrun-store-lease:${schema}`, n: 1 }, { name: `agentrun-test:t_${tagOf("/any/a.test.mjs")}_1_2`, n: 2 }, { name: "psql", n: 1 }, { name: "", n: 2 }];
  assert.deepEqual(byFile(rows, ["test/a.test.mjs", "test/b.test.mjs"]), [["b", 4], ["other", 3], ["a", 2]]);
});

test("the connections are told by what they are for, with how many are idle and of how many schemas", () => {
  const rows = [{ name: "agentrun-store:t_a_1_1", n: 3, idle: 1 }, { name: "agentrun-store-lease:t_a_1_1", n: 2, idle: 2 }, { name: "agentrun-store-lease:t_a_1_2", n: 2, idle: 2 }, { name: "", n: 1, idle: 0 }];
  assert.equal(kindsOf(rows), "5 idle, 2 schemas, agentrun-store-lease 4, agentrun-store 3, unnamed 1");
  assert.equal(kindsOf([]), "0 idle, 0 schemas, none");
});

test("a database that is not there is said in the line, and the run goes on", async () => {
  const counted = await countConnections("postgres://127.0.0.1:1/none", []);
  assert.match(await counted(), /^test-pg: the connections were not counted: .*ECONNREFUSED/);
});
