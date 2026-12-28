import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Agent } from "@/lib/agentForm";
import { type Client, ClientError, problemOf } from "@/lib/client";
import { when } from "@/lib/format";
import type { SignIn } from "@/lib/v2";

/** A browser vendor by name; one this console doesn't know is shown as the server names it. */
const VENDOR: Record<string, string> = { browserbase: "Browserbase", kernel: "Kernel" };
const vendor = (provider: string) => VENDOR[provider] ?? provider;
const runLink = (id: string) => <a href={`#/runs/${encodeURIComponent(id)}`} className="font-mono underline underline-offset-2">{id.slice(-8)}</a>;
/** While a run holds one of the agent's sign-ins, how often the agent is read again, so its Forget comes back once that run
 *  lets go, with no reload. */
export const HELD_POLL_MS = 5_000;
/** "Browserbase", "Browserbase and Kernel", "A, B and C". */
const names = (list: readonly string[]) => (list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

/** The agent's saved browser sign-ins (GET /v2/agents/{id}'s `sign_ins`): a row per vendor, by its name, its state and
 *  when it was last verified, and nothing else of it (the server sends no pointer; nothing beyond those fields is read
 *  here either). Forget is per KEY, as the server forgets (serve's sign-ins.ts forget(): every vendor's sign-in under the
 *  key, refused with 409 sign_in_held while a run holds any of them; it keeps them all under `default`): on the row when
 *  one vendor is under the key, once for the group when several are, its confirm naming each. A run holding any of a
 *  key's sign-ins is named on its row, and the key's Forget waits for it to end; one that takes it meanwhile is said from
 *  the 409. Each vendor's result is named: a delete it didn't confirm, with its message. With none saved, a line only for an
 *  agent whose browser is a vendor's (its `tools` entry resolves to one). */
export function SignIns({ agent, v2, onAgent, poll, refresh }: { agent: Agent; v2: Pick<Client, "forgetSignIn">; onAgent: (agent: Agent) => void; poll: () => void; refresh: () => Promise<boolean> }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; run?: string; tone: "warn" | "error" } | null>(null);
  // The agent the page holds now: a change saved while a Forget waits (the Learning switch) is the one to keep.
  const latest = useRef(agent);
  latest.current = agent;
  // The page's read is a new function at each render: the timer keeps its pace by calling the newest one.
  const pollNow = useRef(poll);
  pollNow.current = poll;
  // The server always serves the list (GET /v2/agents/{id}); an agent read without one has none saved.
  const list = agent.sign_ins ?? [];
  // A run holds one: read the agent again every HELD_POLL_MS until none is held (through the page's own guarded read, so a slow answer never undoes a newer write), so the key's Forget comes back when the
  // run ends (a failed read waits for the next). Not while a Forget is under way: its own read of the agent follows it.
  const held = list.some((s) => s.state === "held");
  useEffect(() => {
    if (!held || busy) return;
    const timer = setInterval(() => pollNow.current(), HELD_POLL_MS);
    return () => clearInterval(timer);
  }, [held, busy]);
  const resolved = agent.tools?.find((t) => t.name === "browser")?.resolved;
  // Hidden with none saved and no vendor browser, unless a forget's result is still to be read.
  if (!list.length && resolved !== "browserbase" && resolved !== "kernel" && !said) return null;
  const groups = [...new Set(list.map((s) => s.key))].map((key) => ({ key, items: list.filter((s) => s.key === key) }));

  const forget = async (key: string) => {
    setBusy(true); setSaid(null);
    try {
      const r = await v2.forgetSignIn(agent.agent_id, key);
      const kept = r.removed.filter((x) => x.at_vendor === "not_deleted");
      const known = kept.length ? { tone: "warn" as const, text: kept.map((x) => `Forgotten here, but ${vendor(x.provider)} didn't confirm the delete. ${x.message ?? ""}`.trim()).join(" ") } : null;
      setSaid(known);
      setAsking(null);
      // The forget went through: a read of the agent that fails after it keeps that, with the key's rows gone here.
      // The read goes through the page's guarded one (a newer save is never put back), which says whether it landed.
      if (!(await refresh())) {
        const now = latest.current;
        onAgent({ ...now, sign_ins: (now.sign_ins ?? []).filter((s) => s.key !== key) });
        setSaid({ tone: "warn", text: `${known ? `${known.text} ` : "Forgotten. "}The agent couldn't be read again.` });
      }
    } catch (e) {
      // serve names the run in `held_by` (its save lease) or `handed_to` (a run it was handed that is still going, or that ended or parked within the vendor's settle window).
      const held = e instanceof ClientError && e.code === "sign_in_held" ? ((e.details?.held_by ?? e.details?.handed_to) as string | undefined) : undefined;
      setSaid(e instanceof ClientError && e.code === "sign_in_held"
        ? { tone: "warn", text: "A run is using this sign-in or has just used it: try again shortly after the run ends or pauses.", ...(held ? { run: held } : {}) }
        : { tone: "error", text: `Not forgotten: ${problemOf(e)}` });
      setAsking(null);
    } finally { setBusy(false); }
  };

  const forgetButton = ({ key, items }: { key: string; items: SignIn[] }) => {
    const label = items.length === 1 ? `Forget the ${vendor(items[0].provider)} sign-in` : `Forget the saved sign-ins for ${names(items.map((s) => vendor(s.provider)))}`;
    const held = items.some((s) => s.state === "held");
    return <Button size="sm" variant="ghost" disabled={busy || held} aria-label={label} title={held ? "A run is using it or has just used it: forget it shortly after that run ends or pauses." : undefined}
      onClick={() => { setSaid(null); setAsking(key); }}>Forget</Button>;
  };

  return (
    <section aria-label="Sign-ins" className="mt-4 max-w-3xl">
      <p className="caps mb-1.5 flex items-center gap-2 text-label text-muted-foreground"><KeyRound className="size-3.5" aria-hidden /> Sign-ins</p>
      {!list.length ? <p className="font-mono text-small text-muted-foreground">No saved sign-ins. The browser keeps one once a run signs in to a site.</p> : (
        <ul className="border">
          {groups.map((g) => (
            <li key={g.key} className="border-b last:border-b-0">
              {g.items.map((s) => (
                <div key={`${s.key}\u0000${s.provider}`} data-sign-in className="px-3 py-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-body font-semibold">{vendor(s.provider)}</span>
                    <span className="font-mono text-label text-muted-foreground">{s.verified_at ? `last verified ${when(s.verified_at)}` : "not verified yet"}</span>
                    {s.state === "held" && s.held_by && <span className="font-mono text-label text-muted-foreground">in use by run {runLink(s.held_by)}</span>}
                    {g.items.length === 1 && <><span className="flex-1" />{forgetButton(g)}</>}
                  </div>
                  {s.state === "unreadable" && <p className="mt-1 text-small text-warning-text">This server's seal key can't open it, so runs start signed out until it's forgotten.</p>}
                </div>
              ))}
              {g.items.length > 1 && <div className="flex justify-end border-t px-3 py-1.5">{forgetButton(g)}</div>}
              {asking === g.key && (
                <div className="mx-3 mb-2 flex flex-wrap items-center gap-2 border bg-card px-3 py-2" role="alertdialog" aria-label="Forget the sign-ins?">
                  <p className="min-w-0 flex-1 text-body">
                    {g.items.length === 1 ? `Forget the ${vendor(g.items[0].provider)} sign-in?` : `Forget the saved sign-ins for ${names(g.items.map((s) => vendor(s.provider)))}?`} The agent's next run with the browser starts signed out.
                  </p>
                  <Button size="sm" variant="solid" disabled={busy} autoFocus onClick={() => void forget(g.key)}>Yes, forget</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(null)}>Keep</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {said && <p className={`mt-2 text-small ${said.tone === "error" ? "text-destructive-text" : "text-warning-text"}`} role="status">{said.text}{said.run && <> Run: {runLink(said.run)}</>}</p>}
    </section>
  );
}
