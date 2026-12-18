import { SettingsSection, settingsBodyClass, settingsIntroClass, settingsPageClass } from "@/components/Settings";
import { KEY_GROUPS } from "./settingsPlaces";
import { pasteFromClipboard } from "@/lib/paste";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { WhatRunsHere } from "@/components/ChatGPTSignIn";
import { RunError } from "@/components/RunError";
import { ProviderIcon } from "@/components/ProviderIcon";
import { HarnessName } from "@/components/HarnessIcon";
import { SecretRow } from "@/components/SecretRow";
import { SecretGrants } from "@/components/SecretGrants";
import { ListSkeleton } from "@/components/Skeleton";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Banner } from "@/components/ui/banner";
import { Input } from "@/components/ui/field";
import { type Client, ClientError } from "@/lib/client";
import { when } from "@/lib/format";
import { keyHelp } from "@/lib/keyHelp";
import type { HarnessInfo } from "@/lib/models";
import { secretLabel, type SecretsWhyNot, WHY_NOT_WORDS } from "@/lib/secrets";
import type { ApiError, SecretMeta, ToolKey, ToolKeyCheck, ToolKeyField, ToolKeys, ToolKeysReenter } from "@/lib/v2";

export { KEY_GROUPS };

const REASON: Record<ToolKeysReenter["reason"], string> = {
  seal_key_changed: "This server's seal key changed since these keys were saved, so they can't be opened.",
  file_unreadable: "The file this server keeps the saved keys in is damaged, so they can't be opened.",
};

const apiError = (e: unknown): ApiError => (e instanceof ClientError ? e.toApiError() : { code: "network", message: e instanceof Error ? e.message : String(e), retryable: false });

/** A saved key's check, as its row says it; null when there is none to say. */
function checkLine(label: string, check: ToolKeyCheck | null | undefined): string | null {
  if (!check) return null;
  if (check.state === "accepted") return `${label} accepted this key · ${when(check.at)}`;
  return `Not checked: ${check.reason}${check.at ? ` · ${when(check.at)}` : ""}`;
}

/** What a run's request last heard the key's provider say of it (`run_refusal`): the provider's words and when (its
 *  status where it said no words: a 401 with no body), and what to do. A check costs nothing, so it cannot see an
 *  account's credit, and it is made only when a key is saved: this is how a key the check accepted reads once its
 *  account runs dry or the key is revoked. Null when no run has heard one. */
function refusalLine(label: string, refusal: ToolKey["run_refusal"] | undefined): { said: string; todo: string } | null {
  if (!refusal) return null;
  const heard = `${label} refused a run's request on this key · ${when(refusal.at)}`;
  return {
    said: refusal.words.trim() ? `${heard}: ${refusal.words}` : `${heard}, with status ${refusal.status} and no message.`,
    todo: refusal.kind === "no_credit" ? "Its account is out of credit: add credit, or replace the key." : "The key itself was refused: replace it.",
  };
}

/** A saved field that no longer opens, said at its row. */
const UNREADABLE = "can't be opened: paste it again";

/** The word on a model key, said wherever the console asks for one: an OpenRouter key runs every model, Jev included. */
export const KEY_ADVICE = "We recommend an OpenRouter key with a dollar cap and an expiration date. Do not share this key with anyone.";

/** Settings → API Keys: each model provider's key (`kind: "model"`) and each key a tool needs, where each of its fields is
 *  set, and a form to add, change or remove the one saved here. A value goes to the server and nowhere else: the
 *  inputs are never filled from it, never kept in the page's state, and cleared after a save or a cancel. `onChange`
 *  follows each save and removal (the server's tools and models may change with its keys). */
/** `writable`: this is the owner's password session (session.secrets_writable), the one that may paste a key. */
/** `plan`: the ChatGPT plan's row (ChatGPTRow), first among the model keys. `harnesses`: the capabilities' harnesses,
 *  listed under the keys as what runs here. */
export function KeysPage({ v2, onChange, writable, whyNot = "sign_in", plan, harnesses }: { v2: Client; onChange?: () => void; writable: boolean; whyNot?: SecretsWhyNot; plan?: ReactNode; harnesses?: readonly HarnessInfo[] }) {
  const [view, setView] = useState<ToolKeys | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [open, setOpen] = useState<{ id: string; mode: "edit" | "remove" } | null>(null);
  const [problem, setProblem] = useState<{ id: string; title: string; error: ApiError } | null>(null);
  const asked = useRef(0);
  const load = () => {
    const n = ++asked.current;
    v2.listToolKeys()
      .then((v) => { if (n === asked.current) { setView(v); setLoadError(null); } })
      .catch((e) => { if (n === asked.current) setLoadError(apiError(e)); });
  };
  useEffect(load, [v2]); // eslint-disable-line react-hooks/exhaustive-deps
  // A write closes only the form that sent it: one opened on another row meanwhile keeps what was typed in it.
  const closeIf = (started: typeof open) => setOpen((o) => (o === started ? null : o));
  const done = (started: typeof open) => { closeIf(started); load(); onChange?.(); };
  const refused = (id: string, title: string, e: unknown, started: typeof open) => {
    setProblem({ id, title, error: apiError(e) });
    // The server may know better than the list shown (a key its launcher now holds): read it again.
    if (e instanceof ClientError && e.code === "key_set_by_server") { closeIf(started); load(); }
  };

  if (!view) return loadError
    ? <ReadError error={loadError} onRetry={load} />
    : <div className="p-5 md:p-8"><ListSkeleton label="Loading API keys" rows={3} /></div>;
  const reenter = view.reenter;
  // The model providers' keys first, then the tools': a group with no key listed is left out, and a lone group needs no
  // heading.
  // A server older than the vault row names no `vault` kind: each row goes in its own kind's group, and an unknown kind in Tool keys.
  const groupOf = (kind: string) => (KEY_GROUPS.some((g) => g.kind === kind) ? kind : "tool");
  const groups = KEY_GROUPS.map((g) => ({ ...g, keys: view.keys.filter((k) => groupOf(k.kind) === g.kind) })).filter((g) => g.keys.length);
  const row = (k: ToolKey) => (
    <KeyRow key={k.id} tool={k} writable={writable} again={!!reenter && k.fields.some((f) => f.stored_unreadable || reenter.fields.includes(f.name))}
      open={open?.id === k.id ? open.mode : null} problem={problem?.id === k.id ? problem : null}
      onOpen={(mode) => { setOpen(mode ? { id: k.id, mode } : null); setProblem(null); }}
      onSave={async (values) => {
        const started = open;
        try { await v2.saveToolKey(k.id, values); } catch (e) {
          if (e instanceof ClientError && e.status === 422) return e;
          refused(k.id, "The key was not saved", e, started);
          return null;
        }
        done(started);
        return null;
      }}
      onRemove={async () => {
        const started = open;
        try { await v2.removeToolKey(k.id); } catch (e) { refused(k.id, "The key was not removed", e, started); return; }
        done(started);
      }} />
  );
  return (
    <div className="h-full overflow-auto">
      <div className={settingsPageClass}>
        <div className={settingsIntroClass}>
          <p className="caps text-label text-muted-foreground">Settings</p>
          <h1 className="mt-1 text-2xl font-semibold">API Keys</h1>
          <p className="mt-2 text-lead text-muted-foreground">A model provider's key, which every agent runs on, and a tool's key, for every agent that uses the tool, kept on this server. A saved key is never shown again. A key for your own app to call this server is under <a className="underline" href="#/settings/api-keys">AgentRun API keys</a>.</p>
        </div>
        <div className={settingsBodyClass}>
          {!writable && <p className="border bg-card p-4 text-body" role="status">{WHY_NOT_WORDS[whyNot]}</p>}
          {loadError && <ReadError inline error={loadError} onRetry={load} />}
          {reenter && (
            <Banner tone="warning" role="alert" aria-label="Keys to enter again" title="Enter these keys again">
              <p>{REASON[reenter.reason]}</p>
              <p className="mt-2 font-mono">{reenter.fields.length ? reenter.fields.join(", ") : "Which keys it held is not known: enter again each key you had saved."}</p>
            </Banner>
          )}
          {groups.map((g) => (
            <SettingsSection key={g.label} label={g.label} title={g.label} note={g.kind === "model" ? <p>{KEY_ADVICE}</p> : undefined}>
              <ul className="border">{g.kind === "model" && plan}{g.keys.map(row)}</ul>
            </SettingsSection>
          ))}
          {groups.some((g) => g.kind === "vault") && <SecretGrants v2={v2} writable={writable} />}
          {harnesses && <WhatRunsHere harnesses={harnesses} />}
        </div>
      </div>
    </div>
  );
}

function ReadError({ error, onRetry, inline = false }: { error: ApiError; onRetry: () => void; inline?: boolean }) {
  return (
    <Banner tone="error" className={inline ? undefined : "m-8"} actions={<Button type="button" size="xs" onClick={onRetry}>Try again</Button>}>
      <p className="font-mono">The API keys could not be read: {error.code}: {error.message}</p>
    </Banner>
  );
}

type RowProps = {
  tool: ToolKey;
  writable: boolean;
  again: boolean;
  open: "edit" | "remove" | null;
  problem: { title: string; error: ApiError } | null;
  onOpen: (mode: "edit" | "remove" | null) => void;
  /** Resolves with a 422 to show by field, else null (saved, or refused and said by the page). */
  onSave: (values: Record<string, string>) => Promise<ClientError | null>;
  onRemove: () => Promise<void>;
};

/** What a vault row kept by the server's host says (host-keys mode). */
const HOST_KEPT = "This server's host keeps the 1Password connection: each run's values come from it, and none is saved here.";

function KeyRow({ tool: k, writable, again, open, problem, onOpen, onSave, onRemove }: RowProps) {
  const row = useRef<HTMLLIElement>(null);
  // Each field's secret ("tool:<KEY>"), and each secret's field (the form's input, and whether a saved one still opens).
  const secretOf = (f: ToolKeyField) => k.secrets.find((s) => secretLabel(s.name) === f.name);
  const fieldOf = (s: SecretMeta) => k.fields.find((f) => f.name === secretLabel(s.name));
  // The fields this page may set: any not set in the environment, which wins.
  const own = k.fields.filter((f) => secretOf(f)?.source !== "env");
  const setCount = k.secrets.filter((s) => s.set).length;
  const refusal = refusalLine(k.label, k.run_refusal);
  // The server's host keeps this connection, per run (a vault's field served as the host's): nothing is pasted here, and
  // Remove clears a token saved here before the host kept it.
  const hostKept = k.fields.some((f) => f.source === "host");
  return (
    <li ref={row} className="border-b p-4 last:border-b-0">
      <div className="flex flex-wrap items-start gap-3">
        <ProviderIcon id={k.id} className="mt-1" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-prose font-semibold">{k.label}</span>
            {hostKept
              ? <Chip tone="success">kept by the host</Chip>
              : <Chip tone={setCount === k.secrets.length ? "success" : "plain"}>{setCount === k.secrets.length ? "set" : setCount ? `${setCount} of ${k.secrets.length} set` : "not set"}</Chip>}
            {again && <Chip tone="warning">enter again</Chip>}
          </p>
          <p className="mt-1.5 font-mono text-small text-muted-foreground">
            {k.kind === "model" ? "Model provider" : k.kind === "vault" ? "Service account: no run is handed it; runs get only the values granted to them" : `Unlocks ${k.unlocks.join(", ")}`}
            {/* A key no harness reads (one only a decision provider uses) names no harnesses, not an empty list. */}
            {k.harnesses.length > 0 && <> · {k.harnesses.length === 1 ? "Harness" : "Harnesses"} {k.harnesses.map((h, i) => <span key={h}>{i ? ", " : ""}<HarnessName harness={h} /></span>)}{k.harnesses.length === 1 && " only"}</>}
          </p>
          {keyHelp(k.id)?.note && <p className="mt-1.5 text-small text-muted-foreground">{keyHelp(k.id)!.note}</p>}
          {hostKept && <p className="mt-1.5 text-small text-muted-foreground">{HOST_KEPT}</p>}
          {checkLine(k.label, k.check) && <p className={`mt-1.5 text-small ${k.check?.state === "accepted" ? "text-success-text" : "text-muted-foreground"}`}>{checkLine(k.label, k.check)}</p>}
          {refusal && k.run_refusal && (
            <p role="status" className="mt-1.5 text-small text-warning-text">
              {refusal.said} {refusal.todo}{" "}
              <a href={`#/runs/${encodeURIComponent(k.run_refusal.run_id)}`} className="underline underline-offset-2">Open the run</a>
            </p>
          )}
          {/* Paste and Replace open the key's form (a key's fields go together); Remove asks to remove what is saved here.
              None while a form or a confirm is open. */}
          <ul className="mt-3 space-y-1.5">
            {k.secrets.map((s) => (
              <SecretRow key={s.name} field={s} stateSaid={k.secrets.length === 1} writable={writable && open === null} note={fieldOf(s)?.stored_unreadable ? UNREADABLE : undefined}
                onPaste={hostKept ? undefined : () => void pasteFromClipboard(() => onOpen("edit"), () => row.current?.querySelector("form")?.elements.namedItem(fieldOf(s)?.name ?? "") as HTMLInputElement | null)}
                onRemove={hostKept || s.source === "console" ? () => onOpen("remove") : undefined} {...(hostKept ? { stored: true } : {})} />
            ))}
          </ul>
          {!own.length && <p className="mt-3 text-small text-muted-foreground">Set when the server starts, and that one wins: change it where the server is started.</p>}
        </div>
      </div>
      {open === "edit" && <KeyForm tool={k} fields={own} onSave={onSave} onCancel={() => onOpen(null)} />}
      {open === "remove" && (
        <div className="mt-4 flex flex-wrap items-center gap-3 border bg-card p-3">
          <p className="min-w-0 flex-1 text-body">{hostKept ? `Remove any ${k.label} token saved here before the host kept the connection?` : <>Remove the {k.label} key saved here?{k.secrets.some((s) => s.source === "env") ? " The one set in the environment stays." : ""}</>}</p>
          <Button size="sm" variant="destructive" onClick={() => void onRemove()}>Remove</Button>
          <Button size="sm" onClick={() => onOpen(null)}>Keep</Button>
        </div>
      )}
      {problem && <div className="mt-4 border"><RunError error={problem.error} title={problem.title} /></div>}
    </li>
  );
}

/** One password input per field the page may set. The inputs are uncontrolled: React mirrors a controlled input's
 *  value into its `value` attribute, and a key must never be in the DOM. Only the fields typed in are sent. */
export function KeyForm({ tool: k, fields, onSave, onCancel }: { tool: ToolKey; fields: ToolKeyField[]; onSave: RowProps["onSave"]; onCancel: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  const [typed, setTyped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<{ fields: Record<string, string>; message: string | null } | null>(null);
  const typedIn = () => fields.some((f) => (form.current?.elements.namedItem(f.name) as HTMLInputElement | null)?.value);
  const clear = () => { form.current?.reset(); setTyped(false); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const values: Record<string, string> = {};
    for (const f of fields) {
      const v = (form.current?.elements.namedItem(f.name) as HTMLInputElement | null)?.value;
      if (v) values[f.name] = v;
    }
    if (!Object.keys(values).length) return;
    setBusy(true); setInvalid(null);
    const refused = await onSave(values);
    setBusy(false);
    if (!refused) { clear(); return; }
    const byField: Record<string, string> = {};
    const rest: string[] = [];
    for (const issue of refused.fields ?? []) {
      const name = issue.field.startsWith("values.") ? issue.field.slice("values.".length) : null;
      if (name && fields.some((f) => f.name === name)) byField[name] = issue.message;
      else rest.push(issue.message);
    }
    setInvalid({ fields: byField, message: rest.length ? rest.join(" ") : Object.keys(byField).length ? null : refused.message });
  };
  // A model provider's: where to get a key (its own page, a new tab) and what one looks like, for someone with none yet.
  const help = keyHelp(k.id);
  return (
    <form ref={form} autoComplete="off" onSubmit={(e) => void submit(e)} onInput={() => setTyped(!!typedIn())} className="mt-4 space-y-4 border bg-card p-4" aria-label={`${k.label} key`}>
      {help && (
        <p className="text-body text-muted-foreground">
          <span className="font-semibold text-foreground">{k.label}</span> · No key yet?{" "}
          <a href={help.url} target="_blank" rel="noopener noreferrer" className="text-primary-text underline underline-offset-2">Get a key</a> (opens in a new tab)
        </p>
      )}
      {fields.map((f) => (
        <label key={f.name} className="block">
          <span className="caps mb-2 block text-small font-semibold">{f.name}</span>
          {f.set && <span className="-mt-1 mb-2 block text-small text-muted-foreground">Saved already. A new value replaces it; leave it empty to keep it.</span>}
          <Input type="password" name={f.name} autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off" data-1p-ignore data-lpignore="true" placeholder={help && fields.length === 1 ? help.placeholder : undefined} />
          {invalid?.fields[f.name] && <span className="mt-2 block font-mono text-small text-destructive-text" role="alert">{invalid.fields[f.name]}</span>}
        </label>
      ))}
      {invalid?.message && <p className="font-mono text-small text-destructive-text" role="alert">{invalid.message}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="solid" disabled={!typed || busy}>{busy ? "Saving" : "Save"}</Button>
        <Button type="button" size="sm" onClick={() => { clear(); onCancel(); }}>Cancel</Button>
      </div>
    </form>
  );
}
