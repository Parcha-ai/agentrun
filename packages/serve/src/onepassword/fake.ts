// A fake 1Password at the SDK's boundary: a client with the SDK's own surface (secrets.resolveAll,
// environments.getVariables, vaults.list), answering in the SDK's own shapes from a fixture file, for tests and for a
// local server shown with no vault (vault.ts FAKE_ENV). It fails as the SDK fails: a connection's error is the SDK's
// own (its throwError turns the core's `{name, message}` into AuthExpiredError, RateLimitExceededError or an Error, as
// it does for the WebAssembly core), and a reference that does not resolve is answered per reference with the SDK's
// error type. It holds what 1Password states of a reference: a part names a vault, item, section or field by its ID
// or, case-insensitively, by its name; a name two of them share is ambiguous; a vault the token can't read is not found.
//
// The fixture is read again at every call, so a demo revokes a token by editing it, and the next read fails:
//
//   { "tokens": { "<token>": { "vaults": ["<vault name or id>"], "environments": ["<id>"], "revoked"?: true, "expired"?: true } },
//     "vaults": [{ "id", "name", "items": [{ "id", "title", "sections"?: [{ "id", "label" }],
//                                           "fields": [{ "id", "label", "value", "section"?: "<section id>",
//                                                        "type"?: "concealed" (the default) | "text" | "totp" | "sshKey" | …,
//                                                        "purpose"?: "USERNAME" | "PASSWORD" | "NOTES" }] }] }],
//     "environments": [{ "id", "name", "variables": [{ "name", "value", "masked"? }] }],
//     "rateLimit"?: { "requests": <n>, "windowMs": <ms> },   // per token; past it, RateLimitExceededError
//     "down"?: true,                                          // every call fails, as 1Password out of reach
//     "stallMs"?: <ms> }                                      // each read of a secret answers only after this long
//
// The words of a revoked or unknown token's error are this fake's: which error the real core gives for each is checked
// in the live test. The server treats every connection error alike (vault.ts failureOf): it fails closed.
import { readFileSync } from "node:fs";
import type { GetVariablesResponse, ResolveAllResponse, ResolveReferenceError, VaultOverview } from "@1password/sdk";
import { parseRef } from "./refs.js";
import type { ClientMaker, VaultClient } from "./vault.js";

type Field = { id: string; label: string; value: string; section?: string; type?: string; purpose?: string };
type Item = { id: string; title: string; sections?: { id: string; label: string }[]; fields: Field[] };
type Vault = { id: string; name: string; items: Item[] };
type Environment = { id: string; name: string; variables: { name: string; value: string; masked?: boolean }[] };
type Token = { vaults?: string[]; environments?: string[]; revoked?: boolean; expired?: boolean };
type Fixture = { tokens?: Record<string, Token>; vaults?: Vault[]; environments?: Environment[]; rateLimit?: { requests: number; windowMs: number }; down?: boolean; stallMs?: number };

/** One of `list` that `part` names: by ID, else by name, case-insensitively; none, or `many` when two share the name. */
function named<T>(list: readonly T[], part: string, id: (t: T) => string, name: (t: T) => string): T | "many" | undefined {
  const byId = list.find((t) => id(t) === part);
  if (byId) return byId;
  const hits = list.filter((t) => name(t).toLowerCase() === part.toLowerCase());
  return hits.length > 1 ? "many" : hits[0];
}

/** `ref` resolved in the vaults `vaults` (the token's), as the SDK answers one reference. */
function resolveOne(vaults: readonly Vault[], text: string): ResolveAllResponse["individualResponses"][string] {
  const fail = (error: ResolveReferenceError) => ({ error });
  const ref = parseRef(text);
  if ("error" in ref || ref.kind !== "item") return fail({ type: "parsing", message: "error" in ref ? ref.error : "not a vault item reference" } as ResolveReferenceError);
  const vault = named(vaults, ref.vault, (v) => v.id, (v) => v.name);
  if (vault === "many") return fail({ type: "tooManyVaults" });
  if (!vault) return fail({ type: "vaultNotFound" });
  const item = named(vault.items, ref.item, (i) => i.id, (i) => i.title);
  if (item === "many") return fail({ type: "tooManyItems" });
  if (!item) return fail({ type: "itemNotFound" });
  let fields = item.fields;
  if (ref.section !== undefined) {
    const section = named(item.sections ?? [], ref.section, (s) => s.id, (s) => s.label);
    if (!section || section === "many") return fail({ type: "noMatchingSections" });
    fields = fields.filter((f) => f.section === section.id);
  }
  const field = named(fields, ref.field, (f) => f.id, (f) => f.label);
  if (field === "many") return fail({ type: "tooManyMatchingFields" });
  if (!field) return fail({ type: "fieldNotFound" });
  const answer = (secret: string) => ({ content: { secret, itemId: item.id, vaultId: vault.id } });
  const type = field.type ?? "concealed";
  // `?ssh-format=openssh` reads an SSH key field (the fixture keeps its value in that format); any other field is refused.
  if (ref.query === "ssh-format=openssh") return type === "sshKey" ? answer(field.value) : fail({ type: "incompatibleSshKeyQueryParameterField" });
  // An attribute other than the value answers that attribute, as 1Password does. A one-time code is one thing this fake
  // does not make: a TOTP field's is refused in the SDK's words for it, never answered with the field's seed.
  const attribute = ref.query?.startsWith("attribute=") ? ref.query.slice("attribute=".length) : "value";
  switch (attribute) {
    case "value":
      return answer(field.value);
    case "id":
      return answer(field.id);
    case "title":
      return answer(field.label);
    case "type":
      return answer(type);
    case "purpose":
      return answer(field.purpose ?? "");
    case "otp":
    case "totp":
      return type === "totp" ? fail({ type: "unableToGenerateTotpCode", message: "the fake 1Password makes no one-time codes" } as ResolveReferenceError) : fail({ type: "incompatibleTOTPQueryParameterField" });
    default:
      return fail({ type: "parsing", message: `the fake 1Password does not answer ?${ref.query}` } as ResolveReferenceError);
  }
}

/** A maker of fake clients over the fixture at `path`. Each maker keeps its own rate-limit window per token. */
export function fakeMaker(path: string): ClientMaker {
  const windows = new Map<string, { start: number; used: number }>();
  const read = (): Fixture => JSON.parse(readFileSync(path, "utf8")) as Fixture;
  return async (token) => {
    const sdk = await import("@1password/sdk");
    // The core's error, raised as the SDK raises it: `name` picks the class (AuthExpired, RateLimitExceeded, or Error).
    const raise = (name: string, message: string): never => sdk.throwError(JSON.stringify({ name, message }));
    /** The fixture and the token's grant, at this call: every check a real call meets before it reads. */
    const admit = (): { fixture: Fixture; grant: Token } => {
      const fixture = read();
      if (fixture.down) raise("Other", "error sending request: connection refused");
      const grant = fixture.tokens?.[token];
      if (!grant) raise("Other", "invalid service account token");
      if (grant!.expired) raise("AuthExpired", "the service account token has expired");
      if (grant!.revoked) raise("Other", "the service account was deleted or its token revoked");
      const limit = fixture.rateLimit;
      if (limit) {
        const now = Date.now();
        const window = windows.get(token);
        const live = window && now - window.start < limit.windowMs ? window : { start: now, used: 0 };
        live.used += 1;
        windows.set(token, live);
        if (live.used > limit.requests) raise("RateLimitExceeded", "rate limit exceeded");
      }
      return { fixture, grant: grant! };
    };
    // A slow 1Password: a read of a secret answers `stallMs` after it was asked (the timer never holds the process open).
    const stalled = async (): Promise<void> => {
      const ms = read().stallMs;
      if (ms) await new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
    };
    const vaultsOf = ({ fixture, grant }: { fixture: Fixture; grant: Token }) => (fixture.vaults ?? []).filter((v) => (grant.vaults ?? []).some((name) => name === v.id || name.toLowerCase() === v.name.toLowerCase()));
    // Signing in reads the token as every call does: an unknown or revoked one fails at createClient, as the SDK's does.
    admit();
    const client: VaultClient = {
      secrets: {
        resolve: async (ref: string) => {
          await stalled();
          const one = resolveOne(vaultsOf(admit()), ref);
          if (!one.content) raise("Other", `error resolving secret reference: ${one.error?.type ?? "other"}`);
          return one.content!.secret;
        },
        resolveAll: async (refs: string[]): Promise<ResolveAllResponse> => {
          await stalled();
          const vaults = vaultsOf(admit());
          return { individualResponses: Object.fromEntries(refs.map((ref) => [ref, resolveOne(vaults, ref)])) };
        },
      } as unknown as VaultClient["secrets"],
      environments: {
        getVariables: async (id: string): Promise<GetVariablesResponse> => {
          const { fixture, grant } = admit();
          const environment = (grant.environments ?? []).includes(id) ? fixture.environments?.find((e) => e.id === id) : undefined;
          if (!environment) raise("Other", "environment not found, or not shared with this service account");
          return { variables: environment!.variables.map((v) => ({ name: v.name, value: v.value, masked: v.masked ?? true })) };
        },
      } as unknown as VaultClient["environments"],
      vaults: {
        list: async (): Promise<VaultOverview[]> => vaultsOf(admit()).map((v) => ({ id: v.id, title: v.name }) as unknown as VaultOverview),
      } as unknown as VaultClient["vaults"],
    };
    return client;
  };
}
