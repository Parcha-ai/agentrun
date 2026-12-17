// The operator's 1Password, read through a service account: the one place this server asks 1Password for anything.
// Three reads, no write: resolve `op://` references, read one Environment's variables, and check the connection. Each
// runs over the official SDK's client (`@1password/sdk`), imported only when a connection is asked for, so a server
// with no 1Password never loads it (its core is 15 MB of WebAssembly). AGENTRUN_1PASSWORD_FAKE names a fixture file
// a fake client answers from instead (fake.ts), shaped as the SDK's: a local server shows the whole path with no vault.
//
// Every failure of the connection itself (a token 1Password refuses, revoked or expired, 1Password out of reach) is a
// VaultFailure, and its caller fails closed: no value is served from a connection that failed. A reference that does
// not resolve (no such vault, item or field, or one the service account can't read) is answered per reference, in
// words that name the reference's part, never a value.
import type { Client } from "@1password/sdk";
import { type VaultRef } from "./refs.js";

/** The service account token's name: 1Password's own (its CLI and SDKs read it), so a server started with it uses it, and
 *  the one a token saved in Settings → API Keys is kept as. Outside the run environment (run-secrets.ts SERVER_ONLY).
 *  Only a host-authorized pane's command environment can receive it through the lease. */
export const TOKEN_ENV = "OP_SERVICE_ACCOUNT_TOKEN";
/** The variable naming a fake's fixture file (fake.ts): set, every connection is the fake's, never 1Password's. */
export const FAKE_ENV = "AGENTRUN_1PASSWORD_FAKE";
/** The integration name 1Password's activity log shows for this server's reads. */
const INTEGRATION = "AgentRun";

/** Why a connection failed, as the SDK tells it apart: `refused` (its AuthExpiredError), `rate_limited` (its
 *  RateLimitExceededError: nothing is wrong with the token), `unreachable` (any other, a revoked token included). */
export type FailureKind = "refused" | "rate_limited" | "unreachable";

/** A failure of the connection, never of one reference. `message` is 1Password's words, cut short, never a value. */
export class VaultFailure extends Error {
  constructor(readonly kind: FailureKind, message: string) {
    super(message);
    this.name = "VaultFailure";
  }
}

/** One reference's answer: its value, or why it has none (1Password's error type, in words). */
export type Resolved = { value: string } | { refused: string };

/** What a lease reads the operator's 1Password with. */
export interface VaultReader {
  /** Each of `refs` (`op://` alone) resolved, by its text. One request for all of them. */
  resolve(refs: readonly VaultRef[]): Promise<Map<string, Resolved>>;
  /** Every variable of the Environment `id`, by name. */
  environment(id: string): Promise<Map<string, string>>;
  /** Resolves when the token works: one read that touches no secret (the vaults it can see). */
  check(): Promise<void>;
}

/** The words for each of 1Password's per-reference error types (the SDK's ResolveReferenceError). */
const REFUSED: Record<string, string> = {
  parsing: "1Password could not parse the reference",
  vaultNotFound: "no vault of that name or ID that the service account can read",
  tooManyVaults: "more than one vault has that name: use its ID",
  itemNotFound: "no item of that name or ID in the vault",
  tooManyItems: "more than one item has that name: use its ID",
  fieldNotFound: "no field of that name or ID in the item",
  tooManyMatchingFields: "more than one field has that name: use its ID or name its section",
  noMatchingSections: "no section of that name or ID in the item",
  incompatibleTOTPQueryParameterField: "?attribute=otp reads a one-time password field, and this field is not one",
  unableToGenerateTotpCode: "1Password could not make the one-time code",
  incompatibleSshKeyQueryParameterField: "?ssh-format reads an SSH key field, and this field is not one",
  sSHKeyMetadataNotFound: "the SSH key's details were not found",
  unsupportedFileFormat: "1Password does not support that file format",
};

/** How many of 1Password's words a failure keeps. */
const WORDS = 200;

/** `error` (whatever the SDK threw) as a VaultFailure. The SDK maps its core's errors to RateLimitExceededError and
 *  AuthExpiredError by name; any other is a plain Error whose words say what failed. Whatever it is, the caller fails
 *  closed: only `rate_limited` keeps what it read. */
export function failureOf(error: unknown): VaultFailure {
  if (error instanceof VaultFailure) return error;
  const name = (error as { constructor?: { name?: string } })?.constructor?.name;
  const words = String((error as Error)?.message ?? error).replace(/\s+/g, " ").trim().slice(0, WORDS) || "no reason given";
  if (name === "RateLimitExceededError") return new VaultFailure("rate_limited", words);
  if (name === "AuthExpiredError") return new VaultFailure("refused", words);
  // Any other: a token 1Password does not know, one revoked, 1Password out of reach. The SDK names none of these apart,
  // so neither does this; 1Password's own words say which, and every one fails closed the same.
  return new VaultFailure("unreachable", words);
}

/** The SDK's client surface this server reads, and nothing more: a fake answers the same (fake.ts). */
export type VaultClient = Pick<Client, "secrets" | "environments" | "vaults">;
/** How a client is made for a token: the SDK's createClient, or the fake's. */
export type ClientMaker = (token: string) => Promise<VaultClient>;

let sdkLoads = 0;
/** How many times this process imported the SDK: a server with no connection never does. */
export const sdkLoadCount = (): number => sdkLoads;

/** The SDK's client maker, the SDK imported on the first call. */
const sdkMaker: ClientMaker = async (token) => {
  sdkLoads += 1;
  const sdk = await import("@1password/sdk");
  return sdk.createClient({ auth: token, integrationName: INTEGRATION, integrationVersion: "1" });
};

/** The maker `env` asks for: the fake's over its fixture when FAKE_ENV names one, else the SDK's. */
export async function makerFor(env: NodeJS.ProcessEnv): Promise<ClientMaker> {
  const fixture = env[FAKE_ENV]?.trim();
  if (!fixture) return sdkMaker;
  const { fakeMaker } = await import("./fake.js");
  return fakeMaker(fixture);
}

/** A reader over `token`. Each read makes its client the first time and keeps it; a failure drops it, so the next read
 *  signs in again (a token revoked since is refused there). A failure drops only the client it came from: one that comes
 *  late from an older client leaves the client made since. */
export function vaultReader(token: string, maker: ClientMaker): VaultReader {
  let client: Promise<VaultClient> | undefined;
  const using = async <T>(read: (client: VaultClient) => Promise<T>): Promise<T> => {
    let mine: Promise<VaultClient> | undefined;
    try {
      mine = client ??= maker(token);
      return await read(await mine);
    } catch (error) {
      if (client === mine) client = undefined;
      throw failureOf(error);
    }
  };
  return {
    async resolve(refs) {
      const items = refs.filter((ref) => ref.kind === "item").map((ref) => ref.ref);
      const out = new Map<string, Resolved>();
      if (!items.length) return out;
      const answer = await using((c) => c.secrets.resolveAll([...new Set(items)]));
      for (const ref of items) {
        const one = answer.individualResponses[ref];
        if (one?.content && typeof one.content.secret === "string") out.set(ref, { value: one.content.secret });
        else {
          const type = one?.error?.type ?? "other";
          out.set(ref, { refused: REFUSED[type] ?? `1Password did not resolve it (${type})` });
        }
      }
      return out;
    },
    async environment(id) {
      const answer = await using((c) => c.environments.getVariables(id));
      return new Map(answer.variables.map((variable) => [variable.name, variable.value]));
    },
    async check() {
      await using((c) => c.vaults.list());
    },
  };
}
