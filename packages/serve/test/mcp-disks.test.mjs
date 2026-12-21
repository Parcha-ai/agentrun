// The MCP endpoint's disk tools over the workspace routes, with Archil's control plane and disk both in memory.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { agentFolderKey } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { mcpClient } from "./computers-held-fixture.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { serve, withEnv } from "./support.mjs";

async function setup(t, env = {}) {
  const region = "aws-us-east-1";
  withEnv(t, { ARCHIL_API_KEY: randomUUID(), AGENTRUN_ARCHIL_REGION: region, ...env }, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const control = archilControlFetch({ region, strict: true });
  const disk = new FakeArchilDisk();
  const opened = [];
  const makeDisk = (options) => {
    opened.push([options.region, options.key()]);
    return Object.assign(disk, { id: options.disk });
  };
  const server = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  const mcp = mcpClient(server);
  const { tools } = (await mcp.request("tools/list")).result;
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const schemas = new Map();
  for (const name of ["disks_list", "disks_files", "disks_read", "disks_write", "disks_delete"]) {
    const tool = tools.find((one) => one.name === name);
    assert.ok(tool, name);
    const writes = name === "disks_write" || name === "disks_delete";
    assert.equal(tool.annotations.readOnlyHint, !writes, name);
    if (writes) {
      assert.equal(tool.annotations.destructiveHint, true, name);
      assert.equal(tool.annotations.idempotentHint, true, name);
    }
    const valid = ajv.compile(tool.outputSchema);
    assert.equal(valid({}), false, name);
    schemas.set(name, valid);
  }
  /** Every answer, a refusal too, has the shape the client was told. */
  const call = async (name, args = {}, code) => {
    const { structuredContent: body } = await mcp.tool(name, args, { ok: code === undefined });
    const valid = schemas.get(name);
    assert.ok(valid(body), `${name}: ${JSON.stringify(valid.errors)}`);
    if (code) assert.equal(body.error.code, code, name);
    return body;
  };
  const make = async () => {
    const made = await server.api("POST", "/workspace/disk");
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body.workspace_disk;
  };
  return { ...server, disk, call, make, opened };
}

test("MCP opens the workspace disk once in its saved region for each file request", async (t) => {
  const { call, make, opened } = await setup(t, {
    AGENTRUN_ARCHIL_REGION: "gcp-us-central1", AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1",
    ARCHIL_API_KEY_AWS_US_EAST_1: "fake-desk-key",
  });
  const disk = await make();
  delete process.env.AGENTRUN_ARCHIL_PLACEMENT;
  assert.equal((await call("disks_list")).workspace_disk.disk_id, disk.disk_id);
  const path = "desk/note.md";
  await call("disks_write", { path, content: "hello" });
  assert.equal((await call("disks_read", { path })).text, "hello");
  assert.ok((await call("disks_files")).files.some(file => file.path === path));
  await call("disks_delete", { path });
  assert.deepEqual(opened, Array(5).fill(["aws-us-east-1", "fake-desk-key"]));
});

test("the disk tools say how to make a missing disk and leave it unmade", async (t) => {
  const { api, call } = await setup(t);
  for (const [name, args] of [["disks_list", {}], ["disks_files", {}], ["disks_read", { path: "desk/notes.md" }]]) {
    const { error } = await call(name, args, "not_found");
    assert.match(error.message, /POST \/v2\/workspace\/disk/);
  }
  assert.equal((await api("GET", "/workspace/disk")).body.workspace_disk, null);
});

test("disks_list names the agent's folder, and a file written under desk/ is read, listed, replaced and deleted", async (t) => {
  const { api, baseUrl, call, make } = await setup(t);
  const agent = await api("POST", "/agents", { definition: { version: 1, name: "Notes", instructions: "Take notes.", skills: [], tools: [] } });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  const id = agent.body.agent_id;
  const folder = `${agentFolderKey(id)}/`;
  const made = await make();
  const { workspace_disk } = await call("disks_list");
  assert.equal(workspace_disk.disk_id, made.disk_id);
  assert.equal(workspace_disk.pending, false);
  assert.deepEqual(workspace_disk.agents, [{ agent_id: id, folder, instructions: `${folder}AGENTS.md` }]);

  const path = "desk/notes.md";
  const content = "Café\n";
  const written = await call("disks_write", { path, content });
  assert.equal(written.path, path);
  assert.equal(written.size_bytes, Buffer.byteLength(content));
  const file = await call("disks_read", { path });
  assert.deepEqual(file, { path, content_type: "text/markdown", size_bytes: written.size_bytes, text: content, truncated: false, url: `${baseUrl}/workspace/disk/files/${path}` });
  const list = await call("disks_files");
  assert.equal(list.truncated, false);
  assert.deepEqual(list.files.map((one) => one.path), ["desk/AGENTS.md", path, `${folder}AGENTS.md`]);
  assert.deepEqual(list.files[1], written);

  await call("disks_write", { path, content: "" });
  assert.equal((await call("disks_read", { path })).text, "");
  assert.deepEqual(await call("disks_delete", { path }), { path, deleted: true });
  await call("disks_read", { path }, "not_found");
  await call("disks_delete", { path }, "not_found");
  const note = `${folder}drafts/100% #1.md`;
  await call("disks_write", { path: note, content });
  await call("disks_delete", { path: `${folder}drafts` }, "invalid_file_path");
  assert.equal((await call("disks_read", { path: note })).text, content);
  await call("disks_delete", { path: note });
});

test("a refused disk write or delete leaves the files alone", async (t) => {
  const { disk, call, make } = await setup(t);
  await make();
  const before = new Map(disk.files);
  for (const path of ["wt/x", "notes.md"]) {
    await call("disks_write", { path, content: "x" }, "system_file_forbidden");
    await call("disks_delete", { path }, "system_file_forbidden");
  }
  await call("disks_write", { path: "desk/notes.md", content: 42 }, "input_invalid");
  assert.deepEqual(new Map(disk.files), before);
});

test("disks_files lists a pane's folder on request, and disks_read gives a download URL for cut text and binary files", async (t) => {
  const { disk, call, make, baseUrl } = await setup(t);
  await make();
  const under = "wt/100% ready";
  const path = `${under}/long #1.txt`;
  const binary = `${under}/data.bin`;
  const prefix = "a".repeat(64 * 1024);
  await disk.putObject(path, Buffer.from(prefix + "end"));
  await disk.putObject(binary, Buffer.from([0, 1, 255]));
  assert.deepEqual((await call("disks_files")).files.map((one) => one.path), ["desk/AGENTS.md"]);
  assert.deepEqual((await call("disks_files", { under })).files.map((one) => one.path), [binary, path]);
  const url = `${baseUrl}/workspace/disk/files/wt/100%25%20ready`;
  const file = await call("disks_read", { path });
  assert.equal(file.truncated, true);
  assert.equal(file.text, prefix);
  assert.equal(file.size_bytes, prefix.length + 3);
  assert.equal(file.url, `${url}/long%20%231.txt`);
  assert.deepEqual(await call("disks_read", { path: binary }), {
    path: binary, content_type: "application/octet-stream", size_bytes: 3, text: null, truncated: false, url: `${url}/data.bin`,
  });
});

test("disks_search answers the typed disks API, and disks_code runs a script over the disk tools with the caller's token: a fan-out of writes and reads, a refused call thrown in its words, nothing said held", async (t) => {
  const { disk, make, ...server } = await setup(t);
  await make();
  const mcp = mcpClient(server);
  const textOf = (result) => result.content.filter((one) => one.type === "text").map((one) => one.text).join("\n");
  const search = await mcp.tool("disks_search", {});
  assert.match(textOf(search), /^declare const disks: \{/m);
  for (const name of ["list", "files", "read", "write", "delete"]) assert.match(textOf(search), new RegExp(`^\\s*${name}\\(args`, "m"), name);
  assert.doesNotMatch(textOf(search), /\bsearch\(args|\bcode\(args/, "the search and code tools are not calls of the API");
  assert.match(textOf(await mcp.tool("disks_search", { query: "write a file" })), /write\(args/);

  const code = `const names = ["a", "b", "c"];
await Promise.all(names.map((n) => disks.write({ path: "desk/fan/" + n + ".txt", content: n.repeat(3) })));
const listed = await disks.files({ under: "desk/fan" });
const read = await Promise.all(names.map((n) => disks.read({ path: "desk/fan/" + n + ".txt" })));
return { listed: listed.files.map((one) => one.path), texts: read.map((one) => one.text) };`;
  const ran = await mcp.tool("disks_code", { code });
  assert.notEqual(ran.isError, true, textOf(ran));
  assert.deepEqual(JSON.parse(textOf(ran)), { listed: ["desk/fan/a.txt", "desk/fan/b.txt", "desk/fan/c.txt"], texts: ["aaa", "bbb", "ccc"] });
  assert.equal(Buffer.from(disk.files.get("desk/fan/b.txt")).toString(), "bbb");
  assert.doesNotMatch(textOf(ran), /Still held/);

  const refused = await mcp.tool("disks_code", { code: `await disks.write({ path: "wt/x.txt", content: "x" }); return "wrote";` }, { ok: false });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /system_file_forbidden|not written through the API/);
  assert.doesNotMatch(textOf(refused), /Still held/);
  assert.equal(disk.files.has("wt/x.txt"), false);

  const python = await mcp.tool("disks_code", { language: "python", code: `r = await disks.read(path="desk/fan/c.txt")\nprint(r["text"])` });
  assert.match(textOf(python), /ccc/);
});

test("a path with a dot segment, an empty segment, a backslash or a leading / is refused by every disk tool, and never reaches another route: nothing is written, removed or read", async (t) => {
  const { api, disk, call, make } = await setup(t);
  await make();
  await call("disks_write", { path: "agents/a1/keep.md", content: "kept" });
  const agent = await api("POST", "/agents", { definition: { version: 1, name: "Keeper", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  const before = new Map(disk.files);
  const bad = [
    "desk/../wt/x.md",
    "../../agents/a1/keep.md",
    // Through the routes' own `..`, a path that would land on the agent's disk route were it resolved as a URL.
    `../../../agents/${agent.body.agent_id}/archil`,
    "/etc/passwd",
    "desk//x.md",
    "desk/./x.md",
    "desk\\x.md",
  ];
  for (const path of bad) {
    await call("disks_write", { path, content: "x" }, "invalid_file_path");
    await call("disks_delete", { path }, "invalid_file_path");
    await call("disks_read", { path }, "invalid_file_path");
  }
  assert.deepEqual(new Map(disk.files), before, "the disk is as it was");
  assert.equal((await api("GET", `/agents/${agent.body.agent_id}`)).status, 200, "the agent is untouched");
  // A typed %2e%2e is a name of its own, encoded again on its way: written and read back as that literal name.
  const literal = "desk/%2e%2e/x.md";
  assert.equal((await call("disks_write", { path: literal, content: "literal" })).path, literal);
  assert.equal((await call("disks_read", { path: literal })).text, "literal");
  assert.equal(Buffer.from(disk.files.get(literal)).toString(), "literal");
});
