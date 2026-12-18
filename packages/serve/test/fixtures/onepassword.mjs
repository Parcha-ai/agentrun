// A fake 1Password's fixture (src/onepassword/fake.ts) for a test: a file in the test's scratch folder, every token and
// value made here at random (never a real one), and edit() to change it between calls (revoke the token, take
// 1Password down), which the fake reads again at its next call.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const made = (prefix) => `${prefix}_${randomBytes(12).toString("hex")}`;

/** A pane with a saved connection. Replace or remove its row without notifying the running lease. */
export async function savedPaneConnection() {
  const { putSealedKey } = await import("../../dist/server-keys.js");
  const { VaultLease } = await import("../../dist/onepassword/lease.js");
  const { paneSecrets } = await import("../../dist/onepassword/pane-secrets.js");
  const sealKey = randomBytes(32);
  let row;
  const store = { sealedKeys: { get: async () => row, put: async (_name, value) => { row = value; } } };
  const save = (token) => putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", token);
  const token = made("ops_fake");
  await save(token);
  const lease = new VaultLease({ env: {}, store, sealKey });
  const audit = [];
  const secrets = paneSecrets({
    agentId: "coder", tokenInBox: new AbortController().signal, settings: { get: async () => undefined },
    lease: () => lease, carry() {}, audit: (lines) => audit.push(...lines),
  });
  return {
    token, secrets, audit, readKey: store.sealedKeys.get,
    async change(kind) {
      if (kind === "disconnect") row = undefined;
      if (kind === "rotation") await save(made("ops_fake"));
    },
  };
}

/** A real pane command over the fixture, and what the CLI should have available to write to its thread. */
export function encodedOutput(fx) {
  const encodings = ["base64", "base64url", "hex"];
  const program = `for (const key of ["OP_SERVICE_ACCOUNT_TOKEN", "GH_TOKEN"]) for (const form of ${JSON.stringify(encodings)}) console.log(Buffer.from(process.env[key]).toString(form))`;
  const command = `agentrun-secret exec --keys GH_TOKEN -- "${process.execPath}" -e '${program}'`;
  const masked = [fx.token, fx.values.github].flatMap((value) => encodings.map((form) => "*".repeat(Buffer.from(value).toString(form).length))).join("\n") + "\n";
  return { command, masked };
}

/** A fixture file in `dir`: two vaults the token reads (Panes, Shared) and one it can't (Ops), an Environment it reads
 *  and one it can't. `values` holds each value by what names it. */
export function onePasswordFixture(dir, { distinctEncodings = false } = {}) {
  // Printable bytes whose standard base64 has both '+' and '/' and ends in padding, unlike base64url.
  const token = made(distinctEncodings ? "ops_fake_??>???" : "ops_fake");
  const values = {
    linear: made("lin_api"),
    github: made("ghp_fake"),
    sectioned: made("sect"),
    shared: made("shared"),
    ops: made("ops_only"),
    envLinear: made("env_lin"),
    envSentry: made("env_sentry"),
    otherEnv: made("other_env"),
  };
  const fixture = {
    tokens: { [token]: { vaults: ["Panes", "shared-id"], environments: ["envpanes01"] } },
    vaults: [
      { id: "vpanes0001", name: "Panes", items: [
        { id: "ilinear001", title: "Linear", fields: [
          { id: "credential", label: "credential", value: values.linear },
          { id: "username", label: "username", value: "agents-bot", type: "text", purpose: "USERNAME" },
          { id: "otp", label: "one-time password", value: made("seed"), type: "totp" },
        ] },
        { id: "igithub001", title: "GitHub Token", sections: [{ id: "sapi", label: "API" }], fields: [
          { id: "password", label: "password", value: values.github },
          { id: "f2", label: "token", value: values.sectioned, section: "sapi" },
        ] },
        // Two items share a title: a name that matches both is ambiguous.
        { id: "itwin00001", title: "Twin", fields: [{ id: "f", label: "credential", value: made("twin") }] },
        { id: "itwin00002", title: "Twin", fields: [{ id: "f", label: "credential", value: made("twin") }] },
      ] },
      { id: "shared-id", name: "Shared", items: [{ id: "ishared001", title: "Sentry", fields: [{ id: "credential", label: "credential", value: values.shared }] }] },
      { id: "vops000001", name: "Ops", items: [{ id: "iops000001", title: "Deploy Host", fields: [{ id: "credential", label: "credential", value: values.ops }] }] },
    ],
    environments: [
      { id: "envpanes01", name: "AgentRun Panes", variables: [{ name: "LINEAR_API_KEY", value: values.envLinear }, { name: "SENTRY_TOKEN", value: values.envSentry, masked: false }] },
      { id: "envother01", name: "Other", variables: [{ name: "OTHER_KEY", value: values.otherEnv }] },
    ],
  };
  const path = join(dir, "1password-fixture.json");
  writeFileSync(path, JSON.stringify(fixture), { mode: 0o600 });
  return {
    path,
    token,
    values,
    /** `change` applied to the fixture as the file holds it, written back. */
    edit(change) {
      const now = JSON.parse(readFileSync(path, "utf8"));
      change(now, token);
      writeFileSync(path, JSON.stringify(now));
    },
  };
}
