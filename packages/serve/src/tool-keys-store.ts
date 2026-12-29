// The keys a person saves for this server's tools, over the one store. Each field's value is a sealed row in store.sealedKeys (server-keys.ts, AAD
// sealed_keys|<name>|sealed); the store holds ciphertext alone and never opens it. The per-key provider checks and the
// seal-key fingerprints that tell "sealed under another key" from "damaged" live in one store.settings row (no secret: a
// check is state and a time, a fingerprint is an HMAC of a fixed label, neither the key nor a hash of it). Only this
// process opens a value, with the server's seal key (seal-key.ts bootSealKey: the server never starts without one).
//
// save/remove return a promise the handler awaits (durable before the 204). The reads are served from an in-memory
// snapshot the server loads once at start (load()), keeps in step with every write and reads again (reload()) once another
// server on the store wrote a key, so a read answers without a round trip.
import { isDeepStrictEqual } from "node:util";
import { decisionsOf } from "./decisions.js";
import { ApiError, invalid } from "./errors.js";
import { turns } from "./in-turn.js";
import { checkKey, type CheckOutcome, type KeyCheck } from "./key-check.js";
import { checkVaultToken } from "./onepassword/check.js";
import { type KeptRefusal, keyVersion } from "./key-refusals.js";
import { type Opened, openSealed, putSealedKey, removeSealedKey, sealFingerprint, UNREADABLE, type Unreadable } from "./server-keys.js";
import { rowSecrets, rowUnlocks, SEAL_KEY_ENV, sealKeyIn, type StartCheck, TOOL_KEYS } from "./tool-keys.js";
import { toolsView } from "./tools.js";
import { type SealedKeys, sealColumn, sealedAt, type Settings } from "./store/index.js";
import { isObject, unknownFields } from "./validate.js";
import { BODY_FIELDS } from "./body-fields.js";

/** Where the per-key checks and seal-key fingerprints live in store.settings: one row, outside the sealed values. */
export const TOOL_KEY_CHECKS_KEY = "tool-key-checks";
const MAX_VALUE_BYTES = 1024;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Every field a person may save (the fields of every key row). */
const FIELDS: readonly string[] = TOOL_KEYS.flatMap((row) => row.fields);

/** The check a key kept before this server checked keys reads as: none was made. */
const UNCHECKED: KeyCheck = { state: "not_checked", reason: "Saved before this server checked keys; save it again to check it" };
/** A check as the store row keeps it, else undefined. */
const keptCheck = (entry: unknown): KeyCheck | undefined =>
  !isObject(entry) ? undefined
  : entry.state === "accepted" && typeof entry.at === "string" ? { state: "accepted", at: entry.at }
  : entry.state === "not_checked" && typeof entry.reason === "string" ? { state: "not_checked", reason: entry.reason, ...(typeof entry.at === "string" ? { at: entry.at } : {}) }
  : undefined;

/** The store slice this layer reads and writes: the sealed key rows and the one settings row for checks. */
type ToolKeysStore = { readonly sealedKeys: Pick<SealedKeys, "all" | "put" | "remove">; readonly settings: Pick<Settings, "get" | "put">; flush(): Promise<void> };

/** The one snapshot the server reads from and keeps in step with every write. `fields` holds each stored field's opened
 *  result (value, or why it does not open); `checks` the per-key provider checks; `seals` the seal-key fingerprint each
 *  field was sealed under, kept so a later start under another key reads it as seal_key_changed; `changed` when each
 *  field's value was saved: its own sealed_keys row's updated_at (one row holds one field's value, and only that field's
 *  save writes it, so the row's time is the credential's own). */
type Snapshot = { fields: Map<string, Opened>; checks: Map<string, KeyCheck>; seals: Map<string, string>; changed: Map<string, number> };

/** What the start's log line says to a person when saved keys do not open, by why: where they are kept is the server's
 *  store (`kept=store`), and what to do is to save them again in the console's Settings. */
export const REENTER_SAID: Readonly<Record<(typeof UNREADABLE)[number], string>> = {
  seal_key_changed: "these saved keys were sealed under another seal key, so they do not open: save them again in Settings → API Keys",
  file_unreadable: "these saved keys do not read: save them again in Settings → API Keys",
};

/** The saved tool keys over the store. `toolKeysOverStore` builds it; the server awaits load() once before the first read. */
class ToolKeysOverStore {
  private readonly key: Buffer;
  private readonly sealCheck: string;
  private said = "";
  private snapshot: Snapshot = { fields: new Map(), checks: new Map(), seals: new Map(), changed: new Map() };
  /** The checks of the keys the server was started with, by key id, each once it answered (checkServer). In memory only. */
  private readonly started: Record<string, StartCheck> = {};
  /** When this server began: a refusal of the key it was started with is of this start's key once heard since (view's
   *  run_refusal). */
  private readonly startedAt = Date.now();
  /** A save, a removal and a reload, one at a time: a reload that read the rows before a save never lands over it. */
  private readonly inTurn = turns();

  constructor(private readonly store: ToolKeysStore, private readonly env: NodeJS.ProcessEnv, private readonly say: (fields: Record<string, string>) => void) {
    // There is always a seal key (seal-key.ts bootSealKey): no tool key is ever kept, or read, without one.
    const key = sealKeyIn(env[SEAL_KEY_ENV], "tool keys");
    this.key = key;
    this.sealCheck = sealFingerprint(key);
  }

  /** Reads the store once into the snapshot: each sealed field opened now, the checks and the fingerprints beside them.
   *  Awaited once at start, before the first read. */
  load(): Promise<void> {
    return this.inTurn(() => this.read());
  }

  /** Reads the store again, another server on it having written: whether a key's value, or when it was saved, changed. */
  reload(): Promise<boolean> {
    return this.inTurn(async () => {
      const { fields, changed } = this.snapshot;
      await this.read();
      return !isDeepStrictEqual([fields, changed], [this.snapshot.fields, this.snapshot.changed]);
    });
  }

  private async read(): Promise<void> {
    const { checks, seals } = this.readChecks(await this.store.settings.get(TOOL_KEY_CHECKS_KEY));
    const fields = new Map<string, Opened>();
    const changed = new Map<string, number>();
    for (const row of await this.store.sealedKeys.all()) {
      if (!FIELDS.includes(row.name)) continue; // the sealed_keys table also holds Archil's keys, which are not tool keys
      fields.set(row.name, openSealed(this.key, row.name, row.sealed, seals.get(row.name)));
      changed.set(row.name, row.updatedAt);
    }
    this.snapshot = { fields, checks, seals, changed };
  }

  /** The checks and fingerprints the settings row holds, failing closed (an unreadable row reads as none, so no value is
   *  lost and each field is just asked to be checked again). */
  private readChecks(read: unknown): { checks: Map<string, KeyCheck>; seals: Map<string, string> } {
    const checks = new Map<string, KeyCheck>();
    const seals = new Map<string, string>();
    if (isObject(read) && read.v === 1) {
      if (isObject(read.checks)) for (const [id, entry] of Object.entries(read.checks)) { const check = keptCheck(entry); if (check) checks.set(id, check); }
      if (isObject(read.seals)) for (const [name, fp] of Object.entries(read.seals)) if (typeof fp === "string") seals.set(name, fp);
    }
    return { checks, seals };
  }

  /** The stored value of the field `name`, opened; undefined with none, or one that does not open: never a clear fallback. */
  value(name: string): string | undefined {
    if (!FIELDS.includes(name)) return undefined;
    const opened = this.snapshot.fields.get(name);
    return opened && "value" in opened ? opened.value : undefined;
  }

  /** Every stored value that opens, by field name. */
  values(): Record<string, string> {
    return Object.fromEntries(FIELDS.flatMap((name) => {
      const value = this.value(name);
      return value === undefined ? [] : [[name, value] as const];
    }));
  }

  /** GET: each key's fields, whether set and where from (never a value), what it unlocks, its check, what a run last heard
   *  its provider say of it (`run_refusal`: the store row's refusal, `refusals`, of the key in use by its version, and for
   *  the key this server was started with, heard since it started; key-refusals.ts), and what to enter again, with why.
   *  Over the snapshot. */
  view(offers: Parameters<typeof rowUnlocks>[3] = [], refusals: ReadonlyMap<string, KeptRefusal> = new Map()) {
    const again: { name: string; why: Unreadable }[] = [];
    const tools = toolsView(this.env);
    const providers = decisionsOf(this.env);
    const keys = TOOL_KEYS.map((row) => {
      const fields = row.fields.map((name) => {
        if (this.env[name]) return { name, set: true, source: "server" as const };
        const opened = this.snapshot.fields.get(name);
        if (opened && "value" in opened) return { name, set: true, source: "stored" as const };
        if (opened) again.push({ name, why: opened.unreadable });
        return { name, set: false, source: null, ...(opened ? { stored_unreadable: true as const } : {}) };
      });
      const check = fields[0].source === "stored" ? (this.snapshot.checks.get(row.id) ?? UNCHECKED) : fields[0].source === "server" ? (this.started[row.id] ?? null) : null;
      const secrets = rowSecrets(row, fields, (name) => {
        const at = this.snapshot.changed.get(name);
        return at === undefined ? null : new Date(at).toISOString();
      });
      // A refusal of the key in use alone, by its version (key-refusals.ts keyVersion, as a claim's runner read it): one of
      // a key it replaced, or of a key a runner's own environment holds, is another key's; one of the key the server was
      // started with, heard before this start, may have been of another key started with before.
      const version = keyVersion(fields[0].source === "server", fields[0].source === "stored" ? this.snapshot.changed.get(row.fields[0]) : undefined);
      const refusal = refusals.get(row.id);
      const ours = refusal && version !== undefined && refusal.key_version === version && (version !== "env" || Date.parse(refusal.at) > this.startedAt);
      const run_refusal = ours ? { kind: refusal.kind, status: refusal.status, words: refusal.words, at: refusal.at, run_id: refusal.run_id } : null;
      return { id: row.id, kind: row.kind, label: row.label, ...rowUnlocks(row, tools, providers, offers), fields, secrets, check, run_refusal };
    });
    const reason = UNREADABLE.find((why) => again.some((field) => field.why === why));
    const reenter = reason ? { reason, fields: again.map((field) => field.name) } : null;
    const said = JSON.stringify(reenter);
    if (reenter && said !== this.said) this.say({ condition: reenter.reason, kept: "store", fields: reenter.fields.join(",") || "unknown", said: REENTER_SAID[reenter.reason], level: "warn" });
    this.said = said;
    return { keys, reenter };
  }

  /** Each tool key the server is started with, checked against its provider once (key-check.ts), all at once; `answered`
   *  as each answers unless `stop` came first. Held in memory for this start. */
  async checkServer(fetchFor: (id: string) => Promise<typeof fetch | null>, stop: AbortSignal, answered: () => void): Promise<void> {
    await Promise.all(TOOL_KEYS.filter((row) => (row.kind === "tool" || row.kind === "vault") && this.env[row.fields[0]]).map(async (row) => {
      const name = row.fields[0];
      if (row.kind === "vault") {
        const outcome = await checkVaultToken(this.env[name] as string, this.env, undefined, stop, name).catch(() => undefined);
        if (!outcome || stop.aborted) return;
        this.started[row.id] = outcome.state === "refused" ? { state: "refused", reason: `${outcome.message} when this server started: set the right one where AgentRun starts, then restart it`, at: new Date().toISOString() } : outcome;
        answered();
        return;
      }
      let fetcher: typeof fetch | null;
      try {
        fetcher = await fetchFor(row.id);
      } catch (error) {
        if (stop.aborted) return;
        const why = (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name ?? "an error";
        this.started[row.id] = { state: "not_checked", reason: `${row.label}'s key could not be checked: its check did not start (${why})`, at: new Date().toISOString() };
        answered();
        return;
      }
      if (!fetcher) return;
      const outcome = await checkKey(row, this.env[name] as string, this.env, fetcher, undefined, stop, name).catch(() => undefined);
      if (!outcome || stop.aborted) return;
      this.started[row.id] = outcome.state === "refused" ? { state: "refused", reason: `${outcome.message} when this server started: set the right one where AgentRun starts, then restart it`, at: new Date().toISOString() } : outcome;
      answered();
    }));
  }

  /** The variables of the keys the server was started with that their provider refused at the start, each with why. */
  refused(): Record<string, string> {
    return Object.fromEntries(TOOL_KEYS.flatMap((row) => {
      const check = this.started[row.id];
      return check?.state === "refused" ? [[row.fields[0], check.reason] as const] : [];
    }));
  }

  /** A PUT's check, before save(): the key it sends checked against its provider, or 422 when the provider refuses it;
   *  undefined when the body sends no key. */
  async check(id: string, body: Record<string, unknown>, fetchFor: (id: string) => Promise<typeof fetch | undefined>, stop?: AbortSignal): Promise<KeyCheck | undefined> {
    const { row, values } = this.admit(id, body);
    const name = row.fields[0];
    if (values[name] === undefined) return undefined;
    // A vault's token is checked by signing in with it (onepassword/check.ts), never with a provider's HTTP call.
    const outcome: CheckOutcome = row.kind === "vault" ? await checkVaultToken(values[name] as string, this.env, undefined, stop) : await checkKey(row, values[name] as string, this.env, await fetchFor(row.id), undefined, stop);
    if (outcome.state === "refused") throw invalid([{ field: `values.${name}`, reason: "refused_by_provider", message: outcome.message }]);
    return outcome;
  }

  /** PUT: each of `body.values` sealed under the seal key in its own row, the check kept for the key when given; the key's
   *  other fields stay as they are. Durable before it resolves (as writeDurableSync was), so a 204 never outruns the disk. */
  async save(id: string, body: Record<string, unknown>, check?: KeyCheck): Promise<void> {
    const { row, values } = this.admit(id, body);
    return this.inTurn(() => this.write(row, values, check));
  }

  private async write(row: (typeof TOOL_KEYS)[number], values: Record<string, unknown>, check?: KeyCheck): Promise<void> {
    // The checks and fingerprints are one row, written whole: another server's are read first, so they are kept.
    await this.read();
    for (const [name, value] of Object.entries(values)) {
      await putSealedKey(this.store, this.key, name, value as string);
      this.snapshot.fields.set(name, { value: value as string });
      this.snapshot.seals.set(name, this.sealCheck);
    }
    // Each saved field's time is its row's, as the store wrote it (as a restart reads it back): the others' stay.
    for (const stored of await this.store.sealedKeys.all()) if (Object.hasOwn(values, stored.name)) this.snapshot.changed.set(stored.name, stored.updatedAt);
    if (values[row.fields[0]] !== undefined) this.snapshot.checks.delete(row.id);
    if (check) this.snapshot.checks.set(row.id, check);
    await this.writeChecks();
    await this.store.flush();
  }

  /** DELETE: the key's stored fields gone, and its check. Refused only when the server sets every field of it. */
  async remove(id: string): Promise<void> {
    const row = this.row(id);
    if (row.fields.every((name) => this.env[name])) this.notServers(row.fields);
    return this.inTurn(() => this.erase(row));
  }

  private async erase(row: (typeof TOOL_KEYS)[number]): Promise<void> {
    // A key another server on the store saved goes too: this one may not have read it yet.
    await this.read();
    if (!row.fields.some((name) => this.snapshot.fields.has(name))) return;
    for (const name of row.fields) {
      if (this.snapshot.fields.has(name)) await removeSealedKey(this.store, name);
      this.snapshot.fields.delete(name);
      this.snapshot.seals.delete(name);
      this.snapshot.changed.delete(name);
    }
    this.snapshot.checks.delete(row.id);
    await this.writeChecks();
    await this.store.flush();
  }

  /** The checks and fingerprints written back as one settings row. */
  private async writeChecks(): Promise<void> {
    await this.store.settings.put(TOOL_KEY_CHECKS_KEY, { v: 1, checks: Object.fromEntries(this.snapshot.checks), seals: Object.fromEntries(this.snapshot.seals) });
  }

  /** What a PUT may save: the key's row and the body's values, or 422 (the body), 409 (a field the server's). No message
   *  holds a value. */
  private admit(id: string, body: Record<string, unknown>) {
    const row = this.row(id);
    const issues = unknownFields(body, BODY_FIELDS.saveToolKey);
    const values = isObject(body.values) ? body.values : {};
    if (!Object.keys(values).length) issues.push({ field: "values", reason: body.values === undefined ? "missing" : "wrong_type", message: `values holds one or more of ${row.fields.join(", ")}, by name` });
    for (const [name, value] of Object.entries(values)) {
      const field = `values.${name}`;
      if (!(row.fields as readonly string[]).includes(name)) issues.push({ field, reason: "not_allowed", message: `The key ${row.id} has the fields ${row.fields.join(", ")}.` });
      else if (typeof value !== "string" || value === "") issues.push({ field, reason: "wrong_type", message: `${name} is text, not empty` });
      else if (CONTROL.test(value)) issues.push({ field, reason: "invalid", message: `${name} holds a control character` });
      else if (Buffer.byteLength(value) > MAX_VALUE_BYTES) issues.push({ field, reason: "too_long", message: `${name} is at most ${MAX_VALUE_BYTES} bytes` });
    }
    if (issues.length) throw invalid(issues);
    this.notServers(Object.keys(values));
    return { row, values };
  }

  private row(id: string) {
    const row = TOOL_KEYS.find((r) => r.id === id);
    if (!row) throw invalid([{ field: "key_id", reason: "not_an_option", message: `The tool keys are ${TOOL_KEYS.map((r) => r.id).join(", ")}.` }]);
    return row;
  }

  /** 409 when this server's own environment sets one of `names`: that one wins, and is changed where the server starts. */
  private notServers(names: readonly string[]): void {
    const held = names.filter((name) => this.env[name]);
    if (held.length) throw new ApiError("key_set_by_server", `This server is started with ${held.join(" and ")}: change it where the server is started.`, { details: { fields: held } });
  }
}

export type { ToolKeysOverStore };

/** The saved tool keys over the one store, awaited load() once at start before the first read. `env` is what the server is
 *  started with (its own keys, and its seal key; never a saved one). */
export function toolKeysOverStore(store: ToolKeysStore, env: NodeJS.ProcessEnv, say: (fields: Record<string, string>) => void): ToolKeysOverStore {
  return new ToolKeysOverStore(store, env, say);
}

/** The bytes a value would be sealed as, for a test that checks a field is sealed at rest, not in the clear. */
export const sealedToolKeyBytes = (key: Buffer, name: string, value: string): Uint8Array => sealColumn(key, sealedAt.sealedKey(name), value);
