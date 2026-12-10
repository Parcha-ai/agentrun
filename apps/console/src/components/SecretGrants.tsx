import { type FormEvent, useEffect, useState } from "react";
import { SettingsSection } from "@/components/Settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { type Client, ClientError } from "@/lib/client";
import type { SecretGrant } from "@/lib/v2";

const EVERY_AGENT = "*";

const words = (e: unknown): string => {
  if (e instanceof ClientError) {
    const error = e.toApiError();
    const fields = (error as { fields?: { message: string }[] }).fields;
    return fields?.length ? fields.map((f) => f.message).join(" ") : error.message;
  }
  return e instanceof Error ? e.message : String(e);
};

/** Settings → API Keys → Vaults: which 1Password values each agent's panes may ask for, by name. A grant holds a
 *  reference, never a value: a pane's command asks for the name (`agentrun-secret exec --keys NAME -- cmd`) and the
 *  server reads the value then, for that command alone. Only the owner's password session changes them (`writable`).
 *  On a workspace with its own disk (GET /v2/workspace/disk), every grant is workspace-wide: each pane reads every
 *  agent's workspace at /ws, so a value one agent's command saves there is every agent's to read. The page says so, and
 *  marks each grant to one agent. */
export function SecretGrants({ v2, writable }: { v2: Client; writable: boolean }) {
  const [grants, setGrants] = useState<SecretGrant[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ agent: EVERY_AGENT, name: "", reference: "" });
  // Whether the workspace has its own disk, made or being made: its panes read every agent's workspace at /ws. A disk
  // that can't be read is taken as none (the grants still show).
  const [sharedDisk, setSharedDisk] = useState(false);
  const load = () => void v2.secretGrants().then((r) => { setGrants(r.grants); setLoadError(null); }, (e) => setLoadError(words(e)));
  useEffect(load, [v2]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void v2.workspaceDisk().then((view) => setSharedDisk(view.on && view.workspace_disk !== null), () => setSharedDisk(false)), [v2]);
  const save = async (next: SecretGrant[]): Promise<boolean> => {
    setBusy(true); setProblem(null);
    try { setGrants((await v2.saveSecretGrants(next)).grants); return true; } catch (e) { setProblem(words(e)); return false; } finally { setBusy(false); }
  };
  const grant = async (e: FormEvent) => {
    e.preventDefault();
    const next = { agent: draft.agent.trim() || EVERY_AGENT, name: draft.name.trim(), reference: draft.reference.trim() };
    if (grants && next.name && next.reference && (await save([...grants, next]))) setDraft({ agent: EVERY_AGENT, name: "", reference: "" });
  };
  const same = (a: SecretGrant, b: SecretGrant) => a.agent === b.agent && a.name === b.name;
  return (
    <SettingsSection titleId="secret-grants" title="Granted to panes" note={<p>None by default. A pane's command asks for a granted name with <code>agentrun-secret exec --keys NAME -- cmd</code>; the value is read from 1Password for that command alone, never put in the agent's own environment, and cut from what the run records. Each grant shows on the run's timeline by name.</p>}>
      {sharedDisk && (
        <p role="note" data-grants-scope="workspace" className="border px-3 py-2 font-mono text-body">
          This workspace has its own disk, so every grant here is workspace-wide. Each agent's pane reads every agent's workspace at <code>/ws</code>: a value one agent's command saves there (a <code>.env</code>, a tool's config) is readable by every agent of this workspace, whichever agent the grant names. Grant only what every agent here may hold. Every pane still cuts each granted value from what it shows, and a command is given only its own agent's names.
        </p>
      )}
      {loadError && (
        <div role="alert">
          <p className="font-mono text-body text-destructive-text">The grants could not be read. {loadError}</p>
          <Button size="sm" onClick={load} className="mt-3">Try again</Button>
        </div>
      )}
      {grants && (grants.length
        ? <ul aria-label="Keys granted to panes" className="border">{grants.map((g) => (
            <li key={`${g.agent}\u0000${g.name}`} data-grant={`${g.agent}:${g.name}`} className="flex items-center justify-between gap-3 border-b px-3 py-2 last:border-b-0">
              <span className="min-w-0 font-mono text-body">
                <span className="font-semibold">{g.name}</span>
                <span className="text-muted-foreground"> · {g.agent === EVERY_AGENT ? "every agent" : sharedDisk ? `${g.agent}, readable by every agent here` : g.agent} · </span>
                <span className="break-all">{g.reference}</span>
              </span>
              {writable && <Button size="sm" disabled={busy} onClick={() => void save(grants.filter((other) => !same(other, g)))}>Remove</Button>}
            </li>
          ))}</ul>
        : <p className="border px-3 py-4 font-mono text-body text-muted-foreground">No key is granted: a pane's <code>agentrun-secret</code> command is refused.</p>)}
      {grants && writable && (
        <form onSubmit={(e) => void grant(e)} aria-label="Grant a key to panes" className="flex flex-wrap gap-2">
          <Input name="grant-agent" aria-label="Agent (an id, or * for every agent)" value={draft.agent} onChange={(e) => setDraft({ ...draft, agent: e.target.value })} placeholder="*" spellCheck={false} autoCapitalize="off" autoCorrect="off" className="w-32" />
          <Input name="grant-name" aria-label="Name (the environment variable)" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="GH_TOKEN" spellCheck={false} autoCapitalize="off" autoCorrect="off" className="w-44" />
          <Input name="grant-reference" aria-label="1Password reference" value={draft.reference} onChange={(e) => setDraft({ ...draft, reference: e.target.value })} placeholder="op://Agents/GitHub/token" spellCheck={false} autoCapitalize="off" autoCorrect="off" className="min-w-64 flex-1" />
          <Button type="submit" size="sm" variant="primary" disabled={busy || !draft.name.trim() || !draft.reference.trim()}>Grant</Button>
        </form>
      )}
      {problem && <p role="alert" className="font-mono text-body text-destructive-text">{problem}</p>}
    </SettingsSection>
  );
}
