// `agentrun-serve secrets connect 1password [--data DIR]` and `agentrun-serve secrets disconnect 1password [--data DIR]`:
// the operator's way to connect a 1Password service account on the server's own host, beside the console's Settings →
// API Keys. The token is read from stdin (never an argument, never typed on a terminal), checked by signing in with
// it, and saved the one way the console saves it (tool-keys-store.ts check, then save): sealed under the seal key in
// the store. Writing a secret takes what the owner's session takes; this command's authority is the host's, as
// `reset-password`'s is, so the API token still writes none (secret-writes.ts).
//
// It opens the store as the server does, so it refuses one a running server holds: with a server up, the console is the
// way in. Nothing it prints holds the token.
import { parseArgs } from "node:util";
import { bootSealKey, withSealKey } from "../seal-key.js";
import { withSecrets } from "../secrets.js";
import { openStore } from "../store/open.js";
import type { Store } from "../store/store.js";
import { toolKeysOverStore } from "../tool-keys-store.js";
import { HOST_MANAGED, hostKeysOn } from "../secret-hook.js";
import { TOKEN_ENV } from "./vault.js";

const USAGE = `agentrun-serve secrets connect 1password [--data DIR]      the service account token on stdin
agentrun-serve secrets disconnect 1password [--data DIR]`;
/** The key row a 1Password connection is saved as (tool-keys.ts TOOL_KEYS). */
const ROW = "onepassword";

type Io = { stdin: NodeJS.ReadableStream & { isTTY?: boolean }; out: (line: string) => void; err: (line: string) => void; env: NodeJS.ProcessEnv };

/** Everything on stdin, its one trailing newline off; refused on a terminal, where what is typed is shown. */
async function readToken(io: Io): Promise<string | undefined> {
  if (io.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

/** The command's exit code: 0 done, 1 refused (in words), 2 a wrong command line. `dataOf`: the default data directory. */
export async function secretsMain(args: readonly string[], dataOf: () => string, io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: { data: { type: "string" } }, allowPositionals: true });
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const [verb, vault, ...rest] = parsed.positionals;
  if ((verb !== "connect" && verb !== "disconnect") || vault !== "1password" || rest.length) {
    io.err(USAGE);
    return 2;
  }
  // Host-keys mode: the host keeps each workspace's connection, and this server saves none. A disconnect still removes
  // a token saved before the install moved to the host.
  if (verb === "connect" && hostKeysOn(io.env)) {
    io.err(`agentrun-serve secrets: ${HOST_MANAGED}`);
    return 1;
  }
  // The launcher hands its secrets apart from the environment (secrets.ts): read as the server reads them.
  const handed = withSecrets(io.env);
  if (handed[TOKEN_ENV]) {
    io.err(`agentrun-serve secrets: this host sets ${TOKEN_ENV}, which wins over a saved token: change it where the server starts.`);
    return 1;
  }
  const token = verb === "connect" ? await readToken(io) : undefined;
  if (verb === "connect" && !token) {
    io.err(`agentrun-serve secrets connect 1password: the token is read from stdin, never typed on a terminal or given as an argument: \`agentrun-serve secrets connect 1password < token-file\`, or pipe it from your secret manager.`);
    return 1;
  }
  const dir = parsed.values.data ?? dataOf();
  let store: Store;
  try {
    store = await openStore({ dataDir: dir, role: "server" });
  } catch (error) {
    io.err(`agentrun-serve secrets: ${(error as Error).message}\nWith the server running, connect 1Password in its console instead: Settings → API Keys → 1Password.`);
    return 1;
  }
  let release: (() => void) | undefined;
  try {
    const seal = await bootSealKey(store, dir, { role: "server", say: (line) => io.err(line.trimEnd()) });
    release = seal.release;
    const env = withSealKey(handed, seal.text);
    const keys = toolKeysOverStore(store, env, () => undefined);
    await keys.load();
    if (verb === "disconnect") {
      await keys.remove(ROW);
      // In host-keys mode the host keeps the connection that runs read: removing a token saved here changes none of it.
      io.out(hostKeysOn(io.env) ? `The 1Password token saved here is removed. Runs still read 1Password through this server's host, which keeps the connection: change it there.` : "1Password is disconnected: no run reads from it from its next read on.");
      return 0;
    }
    const body = { values: { [TOKEN_ENV]: token! } };
    let check;
    try {
      check = await keys.check(ROW, body, async () => undefined);
    } catch (error) {
      // A 422 (errors.ts invalid): the token's shape, or 1Password refusing it, in words that never hold it.
      io.err(`agentrun-serve secrets connect 1password: ${(error as Error).message}`);
      return 1;
    }
    await keys.save(ROW, body, check);
    io.out(check?.state === "accepted" ? "1Password is connected: the token signed in, and is sealed in the store." : `1Password's token is saved, sealed in the store, but not checked: ${check?.state === "not_checked" ? check.reason : "no check was made"}.`);
    return 0;
  } catch (error) {
    io.err(`agentrun-serve secrets: ${(error as Error).message}`);
    return 1;
  } finally {
    release?.();
    await store.close();
  }
}
