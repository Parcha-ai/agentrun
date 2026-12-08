import { FolderTree } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ListSkeleton } from "@/components/Skeleton";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tip";
import { Textarea } from "@/components/ui/field";
import { type Client, ClientError, problemOf } from "@/lib/client";
import type { WorkspaceDisk } from "@/lib/v2";

/** The section's one line: what the disk is and what its instruction files do. */
export const DISK_COPY = "One disk every pane of this workspace mounts whole: each pane writes its own folder and reads the others' live. Every agent reads the workspace's instructions, then its own.";

/** One instruction file people write on the disk: the workspace's, or an agent's (`agentId`, shown by its name). */
type Row = { key: string; label: string; path: string; agentId?: string };
/** A file open in place. `text` is null until a read succeeds (a 404 opens it empty: the file is new), and stays null
 *  after a failed read, so a file that could not be read is never saved over. */
type Editing = { row: Row; read: number; text: string | null; problem: string | null; saving: boolean };

/** EXPERIMENTAL. Settings → Workspace → Workspace disk, over GET and POST /v2/workspace/disk and GET and PUT
 *  /v2/workspace/disk/files/{path}: the disk's id, or Set up when there is none; then the workspace's desk/AGENTS.md and
 *  each agent's agents/<agent>/AGENTS.md, each opened in place to read and edit, saved whole. A save refused, or a file
 *  that can't be read, is said under it as the server said it. One file is open at a time, and it is read-only while
 *  its save is in flight. */
export function WorkspaceDiskSection({ v2 }: { v2: Client }) {
  const [view, setView] = useState<WorkspaceDisk | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  /** Each agent's name by id, as GET /agents/{id} gives it: an agent whose read fails stays shown by its id. */
  const [names, setNames] = useState<Record<string, string>>({});
  const reads = useRef(0);
  /** Each open()'s own number: a read answers only the open that asked for it, never a later one of the same file. */
  const fileReads = useRef(0);

  const load = useCallback(() => {
    const n = ++reads.current;
    setProblem(null);
    v2.workspaceDisk().then((v) => { if (n === reads.current) setView(v); }, (e) => { if (n === reads.current) setProblem(problemOf(e)); });
  }, [v2]);
  useEffect(load, [load]);
  const agentIds = (view?.workspace_disk?.agents ?? []).map((agent) => agent.agent_id).join("\n");
  useEffect(() => {
    let live = true;
    for (const id of agentIds ? agentIds.split("\n") : []) {
      v2.getAgent(id).then(({ agent }) => {
        const name = agent.definition?.name?.trim();
        if (live && name) setNames((now) => (now[id] === name ? now : { ...now, [id]: name }));
      }, () => { /* shown by its id */ });
    }
    return () => { live = false; };
  }, [v2, agentIds]);

  const setUp = async () => {
    setBusy(true); setProblem(null);
    try { const made = await v2.ensureWorkspaceDisk(); setView({ on: made.on, workspace_disk: made.workspace_disk }); }
    catch (err) { setProblem(problemOf(err)); }
    finally { setBusy(false); }
  };
  const open = async (row: Row) => {
    const read = ++fileReads.current;
    setEditing({ row, read, text: null, problem: null, saving: false });
    try { const text = await v2.readWorkspaceDiskFile(row.path); setEditing((now) => (now?.read === read ? { ...now, text, problem: null } : now)); }
    catch (err) {
      // Not there yet: the file is new, and opens empty. Any other failure keeps the editor closed, so an empty text can't
      // replace instructions that were only out of reach.
      const fresh = err instanceof ClientError && err.status === 404;
      setEditing((now) => (now?.read === read ? { ...now, text: fresh ? "" : null, problem: fresh ? null : problemOf(err) } : now));
    }
  };
  const save = async () => {
    if (!editing || editing.text === null) return;
    const { row, text } = editing;
    setEditing({ ...editing, saving: true, problem: null });
    try { await v2.writeWorkspaceDiskFile(row.path, text); setEditing((now) => (now?.row.key === row.key && now.text === text ? null : now)); }
    catch (err) { setEditing((now) => (now?.row.key === row.key ? { ...now, saving: false, problem: problemOf(err) } : now)); }
  };

  if (!view) return problem
    ? <div className="border p-4" role="alert"><p className="font-mono text-body text-destructive-text">The workspace disk could not be read: {problem}</p><Button size="sm" onClick={load} className="mt-3">Try again</Button></div>
    : <ListSkeleton label="Loading the workspace disk" rows={2} />;

  const disk = view.workspace_disk;
  const rows: Row[] = disk ? [{ key: "desk", label: "Workspace", path: disk.desk }, ...disk.agents.map((agent) => ({ key: agent.agent_id, label: names[agent.agent_id] ?? agent.agent_id, path: agent.instructions, agentId: agent.agent_id }))] : [];

  return (
    <section aria-label="Workspace disk" className="border p-4">
      <div className="flex flex-wrap items-center gap-3">
        <FolderTree className="size-4 text-muted-foreground" aria-hidden />
        <span className="font-mono text-prose font-semibold">Workspace disk</span>
        {disk && <span data-workspace-disk className="font-mono text-small text-muted-foreground">{disk.disk_id}</span>}
        <span className="flex-1" />
        {!disk && <Button size="sm" variant="primary" onClick={() => void setUp()} disabled={busy}>{busy ? "Setting up…" : "Set up"}</Button>}
        {disk && <Button size="sm" onClick={() => void setUp()} disabled={busy}>{busy ? "Laying out…" : "Lay out again"}</Button>}
      </div>
      <p className="mt-2 text-body text-muted-foreground">{DISK_COPY}</p>
      {problem && <p role="alert" className="mt-4 border border-destructive/50 px-3 py-2 font-mono text-small text-destructive-text">{problem}</p>}
      {disk && (
        <ul className="mt-4 divide-y border" aria-label="Instructions on the disk">
          {rows.map((row) => (
            <li key={row.key} data-instructions={row.path} className="p-3">
              <div className="flex flex-wrap items-center gap-3">
                {row.agentId !== undefined && row.label !== row.agentId
                  ? <Tip tip={row.agentId}><span tabIndex={0} data-agent-id={row.agentId} className="font-mono text-body font-semibold">{row.label}</span></Tip>
                  : <span data-agent-id={row.agentId} className="font-mono text-body font-semibold">{row.label}</span>}
                <span className="min-w-0 flex-1 truncate font-mono text-small text-muted-foreground">{row.path}</span>
                {editing?.row.key !== row.key && <Button size="sm" onClick={() => void open(row)} disabled={editing !== null}>Edit</Button>}
              </div>
              {editing?.row.key === row.key && (
                <div className="mt-3 space-y-3">
                  {editing.text === null
                    ? !editing.problem && <p role="status" className="text-body text-muted-foreground">Reading {row.path}…</p>
                    : <Textarea aria-label={row.path} value={editing.text} rows={10} spellCheck={false} readOnly={editing.saving}
                        onChange={(e) => { const text = e.currentTarget.value; setEditing((now) => (now && !now.saving ? { ...now, text } : now)); }} />}
                  {editing.problem && <p role="alert" className="font-mono text-small text-destructive-text">{editing.problem}</p>}
                  <div className="flex gap-3">
                    <Button size="sm" onClick={() => setEditing(null)} disabled={editing.saving}>Cancel</Button>
                    {editing.text === null && editing.problem && <Button size="sm" onClick={() => void open(row)}>Read again</Button>}
                    <Button size="sm" variant="primary" onClick={() => void save()} disabled={editing.text === null || editing.saving}>{editing.saving ? "Saving" : "Save"}</Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
