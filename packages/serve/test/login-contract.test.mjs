import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";
import { ChatGPTPlan, PlanSignInRefused } from "../dist/chatgpt-plan.js";
import { loginRoutes } from "../dist/routes/login.js";
import { call, clientOwnerSession, serve, withEnv } from "./support.mjs";

const refused = (code, message) => ({ error: { code, message, retryable: false, request_id: "login" } });

async function fixture(t, mode = "on") {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "login-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const privateValue = randomUUID();
  const output = [];
  const record = (...args) => output.push(inspect(args, { depth: null, maxStringLength: null }));
  const warning = (error) => record(error);
  process.on("warning", warning);
  t.mock.method(console, "warn", record);
  t.after(() => {
    process.off("warning", warning);
    assert.ok(output.every((line) => !line.includes(privateValue)), "private value in sign-in output");
  });
  // Empty PATH and a private home. Neither a CLI nor a person's login is involved.
  withEnv(t, {
    PATH: folder, HOME: folder, CLAUDE_CONFIG_DIR: folder, ANTHROPIC_CONFIG_DIR: join(folder, "anthropic"),
    AGENTRUN_CLAUDE_CODE_LOGIN: mode,
  }, ["CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const server = await serve(t, { runner: false, log: record });
  const session = await clientOwnerSession(server);
  const headers = { ...session, "content-type": "application/json", "x-request-id": "login" };
  async function check(method, path, body, status, expected) {
    const reply = await call(server.port, { method, path: "/v2/settings/" + path, headers, body });
    record(reply.headers, reply.text);
    assert.ok(!output.at(-1).includes(privateValue), "private value in reply");
    assert.equal(reply.status, status);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.text, JSON.stringify(expected));
  }
  return { folder, privateValue, check, data: server.data, record };
}

test("ChatGPT refreshes before view, parses the paste before finish and reports unconfirmed sign-out", async (t) => {
  const { check, privateValue, record } = await fixture(t);
  const trace = [];
  const pending = { authorize_url: "https://example.invalid/sign-in", expires_at: "2030-01-01T00:00:00.000Z" };
  const view = { state: "signed_in", plan: "plus", models: [] };
  let receiver;
  let revoked = false;
  const methods = {
    async refresh() { receiver = this; trace.push("refresh"); },
    view() { assert.equal(this, receiver); trace.push("view"); return { state: "signed_out" }; },
    async startSignIn() { assert.equal(this, receiver); trace.push("start"); return pending; },
    async finishSignIn(url) {
      assert.equal(this, receiver);
      trace.push("finish");
      if (url !== privateValue) {
        const error = new PlanSignInRefused("No sign-in waiting.");
        record(error);
        throw error;
      }
      return view;
    },
    async signOut() { assert.equal(this, receiver); trace.push("out"); return { revoked }; },
  };
  for (const [name, method] of Object.entries(methods)) t.mock.method(ChatGPTPlan.prototype, name, method);
  const finish = "chatgpt/sign-in/finish";
  await check("GET", "chatgpt", undefined, 200, { state: "signed_out" });
  await check("POST", "chatgpt/sign-in", {}, 200, pending);
  await check("POST", finish, "{", 400, refused("bad_request", "the body is not JSON"));
  await check("POST", finish, {}, 400, refused("bad_request", "No sign-in waiting."));
  await check("POST", finish, { redirect_url: privateValue }, 200, view);
  await check("DELETE", "chatgpt", undefined, 200, {
    revoked: false, message: "Signed out here. OpenAI didn't confirm the revocation: remove AgentRun in your ChatGPT settings.",
  });
  revoked = true;
  await check("DELETE", "chatgpt", undefined, 200, { revoked: true });
  assert.deepEqual(trace, ["refresh", "view", "start", "finish", "finish", "out", "out"]);
});

test("Claude reads only a turn-on body and refuses to sign out the machine login", async (t) => {
  const { folder, privateValue, check, data } = await fixture(t);
  const path = "claude-login";
  const own = join(data, "claude-login");
  const view = (state, place, dir) => ({
    state, place,
    command: `CLAUDE_CONFIG_DIR=${dir} CLAUDE_SECURESTORAGE_CONFIG_DIR=${dir} ANTHROPIC_CONFIG_DIR=${join(dir, "anthropic")} claude auth login`,
    can_start: false, folder: dir, machine: { folder, source: "CLAUDE_CONFIG_DIR" },
  });
  const off = view("off", "agentrun", own);
  await check("GET", path, undefined, 200, off);
  await check("POST", path + "/login", {}, 409, refused("agent_not_runnable", "Turn on Claude Code's login on this machine first."));
  await check("PUT", path, { only_me: privateValue }, 422, refused("input_invalid",
    "only_me must be true: confirm you alone run agents on this server, since its runs would use your Claude plan"));
  await check("PUT", path, { only_me: true, place: "machine" }, 200, view("no_cli", "machine", folder));
  await check("POST", path + "/sign-out", {}, 403, refused("forbidden",
    `This is your own Claude Code login on this machine (${folder}), which AgentRun only uses: it never signs it out. Run \`claude auth logout\` in a terminal there to sign it out, or turn the mode off here.`));
  await check("DELETE", path, undefined, 200, off);
});

test("a disabled login refuses the operation by name before parsing its body", async (t) => {
  const { check } = await fixture(t, "off");
  await check("PUT", "claude-login", "{", 404, refused("not_found",
    "turnOnClaudeLogin: Claude Code's login on this machine is off on this server: AGENTRUN_CLAUDE_CODE_LOGIN=off."));
});

test("errors other than a sign-in refusal reach the router unchanged", async () => {
  const failure = Object.assign(new Error("host read failed"), { code: "forbidden" });
  const fail = async () => { throw failure; };
  const routes = loginRoutes({
    plan: { startSignIn: fail },
    loginActions: () => ({ view: fail, signOut: fail }),
  });
  const same = (error) => error === failure;
  await assert.rejects(routes.startChatGPTSignIn(), same);
  await assert.rejects(routes.claudeLogin("getClaudeLogin"), same);
  await assert.rejects(routes.signOutClaudeLogin(), same);
});
