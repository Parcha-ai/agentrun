// A trigger source's sealed settings over the one store (store.triggerSettings): the trigger kernel's one store of them.
// Each (scope, field) is a sealed row, bound to its adapter, scope and field by the store's documented AAD
// trigger_settings|<adapter>|<scope>|<field>; the store holds base64 ciphertext and never opens it, and none is kept in
// the clear (the server always has its seal key: seal-key.ts). The server awaits load() once: get()/values() are
// synchronous off a snapshot the server loads once, keeps in step with every write and reads again once another server on
// the store wrote (reload); set/mint/remove are durable before they resolve.
import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { seal, unseal } from "./sealing.js";
import { invalid } from "./errors.js";
import { keyBytes, MIN_KEY_BYTES, mintSecret, SECRET_PREFIX } from "./standard-webhooks.js";
import { SEAL_KEY_ENV } from "./tool-keys.js";
import type { TriggerSettings } from "./store/index.js";

/** What an adapter keeps sealed, and where: `server`, one set for the server; `trigger`, one set per trigger, by its id.
 *  A field with `mint` is a Standard Webhooks secret this server makes (standard-webhooks.ts), shown once; any other is
 *  given (set). `minBytes`: the fewest bytes its value may hold (standard-webhooks.ts keyBytes), MIN_KEY_BYTES for a key
 *  a request is verified with. `public`: a value that is no secret (an app's id, its name), kept with the rest but never
 *  in the list of the server's secrets, so no run's text is cut of it, and of any length. `format: "pem"`: a PEM private
 *  key, whose lines each are listed as secrets. */
export type SettingsSpec = { scope: "server" | "trigger"; fields: Record<string, { mint?: true; minBytes?: number; public?: true; format?: "pem" }> };
/** The scope of a server-scoped adapter's settings. */
export const SERVER_SCOPE = "server";

/** The store's documented AAD for a trigger setting (store schema `trigger_settings`): the composite row key is in the
 *  AAD, not store/seal.ts's single-row aadOf, which refuses a key holding the separator. */
const aad = (adapterId: string, scope: string, field: string) => `trigger_settings|${adapterId}|${scope}|${field}`;
/** A PEM private key, whole: its BEGIN line, its base64 lines, its END line. */
const PEM = /^-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1PRIVATE KEY-----\s*$/;

/** The store slice this layer reads and writes. */
type SealedSettingsStore = { readonly triggerSettings: Pick<TriggerSettings, "get" | "put" | "removeScope">; flush(): Promise<void> };

/** A scope of its own for a retired value of `scope`: one a scope's removal never matches. Its number is drawn, not counted:
 *  two servers on the store that each counted would write one row, and the first value would be lost. */
const retiredScope = (scope: string) => `retired:${scope}:${randomInt(2 ** 48 - 1)}`;
const isRetired = (scope: string) => /^retired:.+:\d+$/.test(scope);

/** A (scope, field) pair as one key. */
const pair = (scope: string, field: string) => `${scope}\0${field}`;

class SealedSettingsOverStore {
  /** Opened, by scope and field: read at load, then kept with every write, and a scope's read again by refresh. */
  private readonly opened: Record<string, Record<string, string>> = {};
  /** Values this store held and no longer does (replaced, or their scope removed): each kept sealed in a retired row too
   *  (retire), read back at load, so the server's redaction list holds them across a restart. Never a setting. */
  private readonly retired = new Set<string>();
  /** The PEM keys this store held and no longer does (each kept in a retired row too), listed by pemValues. */
  private readonly retiredPem: string[] = [];
  /** Each scope's writes in flight, one after another (serial): two at once never read the same value as the one they
   *  replace. */
  private readonly writing = new Map<string, Promise<void>>();
  /** The (scope, field) pairs kept here that did not open under this server's seal key at load: unset until set again. */
  private readonly unopened = new Set<string>();

  constructor(
    private readonly store: SealedSettingsStore,
    private readonly adapterId: string,
    private readonly spec: SettingsSpec,
    private readonly key: Buffer,
    private readonly say: (fields: Record<string, string>) => void,
  ) {}

  /** Reads this adapter's rows once into the snapshot, opening each; one that does not open under this server's seal key is
   *  said once and reads as unset (no row ever stops the start). Awaited once at start. */
  async load(): Promise<void> {
    const rows = await this.store.triggerSettings.get(this.adapterId);
    for (const row of rows) {
      const retired = isRetired(row.scope);
      try {
        const value = unseal(this.key, Buffer.from(row.sealed, "base64"), aad(this.adapterId, row.scope, row.field)).toString("utf8");
        // A retired row is read into the redaction list alone, never as a setting.
        if (retired) this.remember(row.field, value);
        else (this.opened[row.scope] ??= {})[row.field] = value;
      } catch {
        if (retired) {
          this.say({ condition: "trigger_setting_retired_unopened", adapter: this.adapterId, scope: row.scope, field: row.field, effect: `a retired value that does not open under ${SEAL_KEY_ENV} is not cut from what runs said`, level: "warn" });
          continue;
        }
        this.unopened.add(pair(row.scope, row.field));
        this.say({ condition: "trigger_setting_unopened", adapter: this.adapterId, scope: row.scope, field: row.field, effect: `it does not open under ${SEAL_KEY_ENV}: unset until it is set again`, level: "warn" });
      }
    }
  }

  /** Reads every row again, another server on the store having written: a scope whose settings differ from those held here
   *  is read in its turn (refresh), and what another server retired joins the redaction list. */
  async reload(): Promise<void> {
    const stored = new Map<string, Record<string, string>>();
    for (const row of await this.store.triggerSettings.get(this.adapterId)) {
      let value: string;
      try {
        value = unseal(this.key, Buffer.from(row.sealed, "base64"), aad(this.adapterId, row.scope, row.field)).toString("utf8");
      } catch {
        // Said at the start; one that stopped opening since is noted by its scope's read below.
        if (!isRetired(row.scope) && !stored.has(row.scope)) stored.set(row.scope, {});
        continue;
      }
      if (isRetired(row.scope)) this.remember(row.field, value);
      else stored.set(row.scope, { ...stored.get(row.scope), [row.field]: value });
    }
    for (const scope of new Set([...stored.keys(), ...this.scopes()])) {
      if (!isDeepStrictEqual(stored.get(scope), this.opened[scope])) await this.refresh(scope);
    }
  }

  /** `scope`'s fields as the store holds them now: another server on it may have written or removed them since this one
   *  last did. A value this server held that is gone or replaced stays on its redaction list. */
  refresh(scope: string): Promise<void> {
    return this.serial(scope, () => this.readNow(scope));
  }

  private async readNow(scope: string): Promise<void> {
    const fresh: Record<string, string> = {};
    const unopened: string[] = [];
    for (const row of await this.store.triggerSettings.get(this.adapterId, scope)) {
      try {
        fresh[row.field] = unseal(this.key, Buffer.from(row.sealed, "base64"), aad(this.adapterId, row.scope, row.field)).toString("utf8");
      } catch {
        unopened.push(pair(scope, row.field));
      }
    }
    for (const [field, value] of Object.entries(this.opened[scope] ?? {})) if (fresh[field] !== value) this.remember(field, value);
    for (const key of [...this.unopened]) if (key.startsWith(`${scope}\0`)) this.unopened.delete(key);
    for (const key of unopened) this.unopened.add(key);
    if (Object.keys(fresh).length) this.opened[scope] = fresh;
    else delete this.opened[scope];
  }

  /** A new secret for `scope`'s `field` (one the spec mints), written sealed before it is answered: its only showing. */
  async mint(scope: string, field: string): Promise<string> {
    if (!this.spec.fields[field]?.mint) throw new Error(`${this.adapterId}'s settings mint no ${field}`);
    const secret = mintSecret();
    await this.put(scope, field, secret);
    return secret;
  }

  /** A given value for `scope`'s `field` (a sender's signing secret, a bot's token), written sealed; `as: "utf8"` for a
   *  signing secret that is no `whsec_` one (its whole string is the key). One under its field's
   *  rules is refused, 422, before anything is written. */
  async set(scope: string, field: string, value: string, as?: "utf8"): Promise<void> {
    const spec = this.spec.fields[field];
    if (!spec) throw new Error(`${this.adapterId}'s settings keep no ${field}`);
    if (spec.format === "pem" && !PEM.test(value)) throw invalid([{ field, reason: "invalid", message: `${field} is a PEM private key` }]);
    // A value the redaction list would pass over (whitespace, under 8 bytes) is never kept; a public one is no secret, and a
    // PEM key is listed by its lines (pemValues).
    if (!spec.public && spec.format !== "pem" && (/\s/.test(value) || Buffer.byteLength(value, "utf8") < 8)) throw invalid([{ field, reason: "invalid", message: `${field} is at least 8 bytes, with no whitespace` }]);
    // `utf8`: a sender's own secret, whose whole string is the key (Composio's), not a Standard Webhooks one.
    if (as !== "utf8" && spec.minBytes === MIN_KEY_BYTES && !value.startsWith(SECRET_PREFIX)) throw invalid([{ field, reason: "invalid", message: `${field} is a Standard Webhooks secret: whsec_ and its key in base64` }]);
    if (spec.minBytes !== undefined && (as === "utf8" ? Buffer.byteLength(value, "utf8") : keyBytes(value)) < spec.minBytes) throw invalid([{ field, reason: "too_short", message: `${field} holds at least ${spec.minBytes} bytes` }]);
    await this.put(scope, field, value);
  }

  private put(scope: string, field: string, value: string): Promise<void> {
    return this.serial(scope, () => this.write(scope, field, value));
  }

  private async write(scope: string, field: string, value: string): Promise<void> {
    // The secret it replaces may be one another server on the store wrote since this one last read the scope.
    if (!this.spec.fields[field]?.public) await this.readNow(scope);
    const was = this.opened[scope]?.[field];
    // The value it replaces is kept retired first: a write that fails after it leaves the old one cut, never lost.
    if (was !== undefined && was !== value) await this.retire(scope, field, was);
    await this.store.triggerSettings.put(this.row(scope, field, value));
    await this.store.flush();
    (this.opened[scope] ??= {})[field] = value;
    this.unopened.delete(pair(scope, field));
  }

  /** `value`, once `scope`'s `field`, kept sealed in a retired row of its own: scope `retired:<scope>:<n>` (a scope's
   *  removal, by (adapter, scope), never matches it), sealed under its own AAD, its updated_at the time it was retired.
   *  Read into the redaction list at every load; kept until no run that started before it is left (not pruned yet). */
  private async retire(scope: string, field: string, value: string): Promise<void> {
    // A public field is no secret: nothing to keep.
    if (this.spec.fields[field]?.format !== "pem" && this.secretsOf(field, value).length === 0) return;
    this.remember(field, value);
    await this.store.triggerSettings.put(this.row(retiredScope(scope), field, value));
  }

  /** `work` on `scope` once every write to it started before has settled, failed or not. */
  private serial(scope: string, work: () => Promise<void>): Promise<void> {
    const done = (this.writing.get(scope) ?? Promise.resolve()).then(work, work);
    const tail = done.then(() => undefined, () => undefined);
    this.writing.set(scope, tail);
    void tail.then(() => {
      if (this.writing.get(scope) === tail) this.writing.delete(scope);
    });
    return done;
  }

  /** `value` as `scope`'s `field` row, sealed under that row's own AAD. */
  private row(scope: string, field: string, value: string) {
    return { adapter: this.adapterId, scope, field, sealed: seal(this.key, Buffer.from(value, "utf8"), aad(this.adapterId, scope, field)).toString("base64") };
  }


  /** `scope`'s `field`, opened; undefined when it is not set, or does not open here. */
  get(scope: string, field: string): string | undefined {
    return this.opened[scope]?.[field];
  }

  /** Whether `scope`'s `field` is kept here but did not open under this server's seal key (sealed under another): unset
   *  here, and said once at load, until it is set again. */
  unopenedAt(scope: string, field: string): boolean {
    return this.unopened.has(pair(scope, field));
  }

  /** The live scopes this store keeps (never a retired one), those whose values did not open here among them. */
  scopes(): string[] {
    return [...new Set([...Object.keys(this.opened), ...[...this.unopened].map((key) => key.slice(0, key.indexOf("\0")))])];
  }

  /** A scope's settings gone (a deleted trigger's). Durable before it resolves. */
  remove(scope: string): Promise<void> {
    return this.serial(scope, () => this.removeNow(scope));
  }

  private async removeNow(scope: string): Promise<void> {
    // What another server on the store kept for it goes too: this one may never have read the scope.
    await this.readNow(scope);
    // A scope whose settings did not open here is removed all the same: its rows go with it.
    const unopened = [...this.unopened].filter((key) => key.startsWith(`${scope}\0`));
    if (!(scope in this.opened) && !unopened.length) return;
    for (const key of unopened) this.unopened.delete(key);
    // Each value it held is retired before its live rows go: a run that quoted it before the removal stays cut.
    for (const [field, value] of Object.entries(this.opened[scope] ?? {})) await this.retire(scope, field, value);
    await this.store.triggerSettings.removeScope(this.adapterId, scope);
    await this.store.flush();
    delete this.opened[scope];
  }

  /** Every value held open, and every one rotated or removed since this store opened, for the server's list of its own
   *  secrets: a run that echoes a secret after its rotation is cut all the same. */
  values(): string[] {
    return [...Object.values(this.opened).flatMap((fields) => Object.entries(fields).flatMap(([field, value]) => this.secretsOf(field, value))), ...this.retired];
  }

  /** What of `field`'s `value` is a secret to list with a floor: none for a public field or a PEM key (pemValues lists
   *  that), else the value. */
  private secretsOf(field: string, value: string): string[] {
    const spec = this.spec.fields[field];
    return spec?.public || spec?.format === "pem" ? [] : [value];
  }

  /** Every PEM key held open, or rotated or removed since this store opened: each whole and each of its base64 lines,
   *  the short last one too, listed with no floor (server-secrets.ts `whole`). */
  pemValues(): string[] {
    const pem = (field: string) => this.spec.fields[field]?.format === "pem";
    const forms = (value: string) => [value, ...value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("-----"))];
    return [...Object.values(this.opened).flatMap((fields) => Object.entries(fields).filter(([field]) => pem(field)).flatMap(([, value]) => forms(value))), ...this.retiredPem.flatMap(forms)];
  }

  /** `field`'s `value`, retired, in this process's redaction list: a PEM key by its lines (pemValues), else its secret. */
  private remember(field: string, value: string): void {
    if (this.spec.fields[field]?.format === "pem") {
      if (!this.retiredPem.includes(value)) this.retiredPem.push(value);
    } else for (const secret of this.secretsOf(field, value)) this.retired.add(secret);
  }

}

export type { SealedSettingsOverStore };

/** An adapter's sealed settings over the one store; the server awaits load() once at start before the first
 *  get()/values(). */
export function sealedSettingsOverStore(store: SealedSettingsStore, adapterId: string, spec: SettingsSpec, key: Buffer, say: (fields: Record<string, string>) => void): SealedSettingsOverStore {
  return new SealedSettingsOverStore(store, adapterId, spec, key, say);
}
