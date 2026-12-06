// Connecting the operator's 1Password: a service account token saved in Settings → API Keys as the `onepassword` row (a
// `vault`, which unlocks no tool and reaches no run), checked by signing in before it is kept, sealed at rest; or saved
// on the server's host by `agentrun-serve secrets connect 1password` with the token on stdin, the same way. Against the
// fake at the SDK's boundary (AGENTRUN_1PASSWORD_FAKE): no network, no real token.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { secretsMain } from "../dist/onepassword/connect-command.js";
import { RUN_SECRETS } from "../dist/run-secrets.js";
import { SECRET_NAMES } from "../dist/secrets.js";
import { getSealedKey } from "../dist/server-keys.js";
import { openStore } from "../dist/store/open.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { scratch, serve, storeBytes, withEnv } from "./support.mjs";

const NAMES = ["AGENTRUN_SEAL_KEY", "AGENTRUN_1PASSWORD_FAKE", "OP_SERVICE_ACCOUNT_TOKEN"];
const sealKey = () => randomBytes(32).toString("base64");
const rowOf = (view) => view.keys.find((key) => key.id === "onepassword");
const formsOf = (value) => [value, ...["base64", "base64url", "hex"].map((code) => Buffer.from(value).toString(code))];
const holdsNone = (text, value, where) => { for (const form of formsOf(value)) assert.ok(!String(text).includes(form), `${where} holds the token`); };

/** secretsMain's io: `input` on stdin (a TTY when `tty`), what it says gathered. */
function io(input, { tty = false } = {}) {
  const stdin = Readable.from(input === undefined ? [] : [Buffer.from(input)]);
  if (tty) stdin.isTTY = true;
  const said = { out: [], err: [] };
  return { said, io: { stdin, out: (line) => said.out.push(line), err: (line) => said.err.push(line), env: process.env } };
}

test("the token is the server's alone: a name the launcher holds apart, and one no run is ever handed", () => {
  assert.ok(SECRET_NAMES.includes("OP_SERVICE_ACCOUNT_TOKEN"), "the launcher takes it out of the server's environment");
  assert.ok(!RUN_SECRETS.includes("OP_SERVICE_ACCOUNT_TOKEN"), "keysFor never lays it on a run (run-secrets.ts SERVER_ONLY)");
});

test("Settings → API Keys lists 1Password as a vault, checks a token by signing in with it, keeps one 1Password accepts sealed, and refuses one it doesn't in its words", async (t) => {
  const fx = onePasswordFixture(await scratch(t));
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey(), AGENTRUN_1PASSWORD_FAKE: fx.path }, NAMES);
  const { api, data } = await serve(t);
  const unset = rowOf((await api("GET", "/settings/tool-keys")).body);
  assert.deepEqual({ ...unset, secrets: undefined }, { id: "onepassword", kind: "vault", label: "1Password", unlocks: [], harnesses: [], fields: [{ name: "OP_SERVICE_ACCOUNT_TOKEN", set: false, source: null }], secrets: undefined, check: null, run_refusal: null });

  const wrong = `ops_fake_${randomBytes(12).toString("hex")}`;
  const refused = await api("PUT", "/settings/tool-keys/onepassword", { values: { OP_SERVICE_ACCOUNT_TOKEN: wrong } });
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.body.error.fields.map(({ field, reason }) => [field, reason]), [["values.OP_SERVICE_ACCOUNT_TOKEN", "refused_by_provider"]]);
  assert.equal(refused.body.error.message, "1Password refused this token (invalid service account token)");
  holdsNone(JSON.stringify(refused.body), wrong, "the refusal");
  assert.equal(rowOf((await api("GET", "/settings/tool-keys")).body).fields[0].set, false, "nothing kept");

  assert.equal((await api("PUT", "/settings/tool-keys/onepassword", { values: { OP_SERVICE_ACCOUNT_TOKEN: fx.token } })).status, 204);
  const saved = rowOf((await api("GET", "/settings/tool-keys")).body);
  assert.deepEqual([saved.fields[0].set, saved.fields[0].source, saved.check?.state], [true, "stored", "accepted"]);
  holdsNone(JSON.stringify(saved), fx.token, "GET");
  holdsNone(storeBytes(data).toString("latin1"), fx.token, "the store at rest");

  // A token revoked since it was kept: the next save of it is refused, and the one kept stays as it was.
  fx.edit((f, token) => void (f.tokens[token].revoked = true));
  const again = await api("PUT", "/settings/tool-keys/onepassword", { values: { OP_SERVICE_ACCOUNT_TOKEN: fx.token } });
  assert.equal(again.status, 422);
  assert.match(again.body.error.message, /^1Password refused this token \(.*revoked\)$/);

  assert.equal((await api("DELETE", "/settings/tool-keys/onepassword")).status, 204);
  assert.equal(rowOf((await api("GET", "/settings/tool-keys")).body).fields[0].set, false);
});

test("agentrun-serve secrets connect 1password reads the token from stdin alone, checks it, seals it in the store, and disconnect removes it", async (t) => {
  const dir = await scratch(t);
  const fx = onePasswordFixture(dir);
  const key = sealKey();
  withEnv(t, { AGENTRUN_SEAL_KEY: key, AGENTRUN_1PASSWORD_FAKE: fx.path }, NAMES);
  const data = join(dir, "agents");
  await mkdir(data, { recursive: true });
  const main = (args, input, options) => {
    const run = io(input, options);
    return secretsMain(args, () => data, run.io).then((code) => ({ code, ...run.said }));
  };

  assert.deepEqual((await main(["connect"], "")).code, 2, "a vault is named");
  assert.deepEqual((await main(["connect", "keepass"], "")).code, 2, "only 1Password");
  const tty = await main(["connect", "1password"], undefined, { tty: true });
  assert.equal(tty.code, 1);
  assert.match(tty.err.join("\n"), /read from stdin, never typed on a terminal/);

  const wrong = `ops_fake_${randomBytes(12).toString("hex")}`;
  const refused = await main(["connect", "1password", "--data", data], `${wrong}\n`);
  assert.equal(refused.code, 1);
  assert.match(refused.err.join("\n"), /1Password refused this token \(invalid service account token\)/);
  holdsNone([...refused.out, ...refused.err].join("\n"), wrong, "what it said");

  const connected = await main(["connect", "1password", "--data", data], `${fx.token}\n`);
  assert.equal(connected.code, 0, connected.err.join("\n"));
  assert.deepEqual(connected.out, ["1Password is connected: the token signed in, and is sealed in the store."]);
  holdsNone([...connected.out, ...connected.err].join("\n"), fx.token, "what it said");
  holdsNone(storeBytes(data).toString("latin1"), fx.token, "the store at rest");
  const store = await openStore({ dataDir: data, role: "runner" });
  try {
    assert.equal(await getSealedKey(store, Buffer.from(key, "base64"), "OP_SERVICE_ACCOUNT_TOKEN"), fx.token, "a runner opens it under the seal key");
  } finally {
    await store.close();
  }

  // The server started on it lists it as saved, checked when the command saved it.
  const { api } = await serve(t, { data });
  const row = rowOf((await api("GET", "/settings/tool-keys")).body);
  assert.deepEqual([row.fields[0].source, row.check?.state], ["stored", "accepted"]);
  // With that server up, the command refuses the store it holds, and names the console.
  const held = await main(["disconnect", "1password", "--data", data], "");
  assert.equal(held.code, 1);
  assert.match(held.err.join("\n"), /Settings → API Keys → 1Password/);
});

test("agentrun-serve secrets disconnect 1password removes the saved token", async (t) => {
  const dir = await scratch(t);
  const fx = onePasswordFixture(dir);
  const key = sealKey();
  withEnv(t, { AGENTRUN_SEAL_KEY: key, AGENTRUN_1PASSWORD_FAKE: fx.path }, NAMES);
  const data = join(dir, "agents");
  await mkdir(data, { recursive: true });
  const run = (args, input) => { const one = io(input); return secretsMain(args, () => data, one.io).then((code) => ({ code, ...one.said })); };
  assert.equal((await run(["connect", "1password"], fx.token)).code, 0);
  const gone = await run(["disconnect", "1password"], "");
  assert.equal(gone.code, 0, gone.err.join("\n"));
  const store = await openStore({ dataDir: data, role: "runner" });
  try {
    assert.equal(await getSealedKey(store, Buffer.from(key, "base64"), "OP_SERVICE_ACCOUNT_TOKEN"), undefined);
  } finally {
    await store.close();
  }
});

test("a host that sets OP_SERVICE_ACCOUNT_TOKEN where the server starts is told that one wins, and nothing is saved", async (t) => {
  const dir = await scratch(t);
  const fx = onePasswordFixture(dir);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey(), AGENTRUN_1PASSWORD_FAKE: fx.path, OP_SERVICE_ACCOUNT_TOKEN: fx.token }, NAMES);
  const one = io(fx.token);
  assert.equal(await secretsMain(["connect", "1password"], () => join(dir, "agents"), one.io), 1);
  assert.match(one.said.err.join("\n"), /sets OP_SERVICE_ACCOUNT_TOKEN, which wins over a saved token/);
});
