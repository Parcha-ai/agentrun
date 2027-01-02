import { ArrowLeft, FolderKanban, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { MissionsIcon } from "@/components/MissionsIcon";
import { ArtifactViewer, listedFiles, RunFiles, unshownFile } from "@/components/RunFiles";
import { StatusBadge } from "@/components/StatusBadge";
import { Banner, Button, buttonVariants, Chip, Dialog, Field, Input, tabPanelProps, Tabs, Textarea, pageTitleClass, pageToolbarClass } from "@/components/ui";
import { embedKind } from "@/lib/artifact";
import { type Client, problemOf } from "@/lib/client";
import { runEnded, runTitle, when } from "@/lib/format";
import { uuid } from "@/lib/idempotency";
import { cn } from "@/lib/utils";
import type { MissionSummary, Project, Run, RunFile } from "@/lib/v2";
import { isMedia, viewKind } from "@/lib/viewing";

type ProjectTab = "files" | "activity";

/** Named local projects (`/projects` and `/projects/:id`): browse project folders and view associated missions and runs. */
export function ProjectsPage({ v2, projectId, agentName, go }: { v2: Client; projectId?: string; agentName: (id: string) => string; go: (hash: string) => void }) {
  if (projectId) return <ProjectDetail v2={v2} projectId={projectId} agentName={agentName} go={go} />;
  return <ProjectsList v2={v2} go={go} />;
}

function ProjectsList({ v2, go }: { v2: Client; go: (hash: string) => void }) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const createKey = useRef<string | null>(null);
  const asked = useRef(0);
  const load = useCallback(async () => {
    const n = ++asked.current;
    setLoading(true);
    setError(null);
    try {
      const res = await v2.listProjects();
      if (n === asked.current) setProjects(res.projects);
    } catch (e) {
      if (n === asked.current) setError(problemOf(e));
    } finally {
      if (n === asked.current) setLoading(false);
    }
  }, [v2]);

  useEffect(() => {
    void load();
  }, [load]);

  const closeCreate = () => {
    if (saving) return;
    createKey.current = null;
    setCreating(false);
    setCreateError(null);
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const key = createKey.current ?? uuid();
    createKey.current = key;
    setSaving(true);
    setCreateError(null);
    try {
      const created = await v2.createProject(
        {
          name: name.trim(),
          ...(slug.trim() ? { slug: slug.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
        },
        key,
      );
      createKey.current = null;
      setCreating(false);
      setName("");
      setSlug("");
      setDescription("");
      go(`#/projects/${encodeURIComponent(created.id)}`);
    } catch (err) {
      setCreateError(problemOf(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className={cn(pageToolbarClass, "flex-wrap gap-2 px-5 md:px-8")}>
        <h1 className={pageTitleClass}><FolderKanban className="size-4" aria-hidden /> Projects</h1>
        <div className="ml-auto flex items-center gap-2">
          <Button size="icon" aria-label="Refresh projects" disabled={loading} onClick={() => void load()}>
            <RefreshCw className="size-4" aria-hidden />
          </Button>
          <Button size="sm" variant="primary" onClick={() => { setCreateError(null); setCreating(true); }}>
            <Plus aria-hidden /> New project
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-5 py-6 md:px-8">
        <div className="mx-auto flex max-w-page flex-col gap-5">
          <p className="text-body text-muted-foreground">
            Projects keep a persistent local folder shared across runs and missions. Attach a project when starting a mission so the lead agent and specialist agents work in the same directory.
          </p>

          {error ? (
            <Banner tone="error" actions={<Button size="xs" onClick={() => void load()}>Retry</Button>}>
              Could not load projects: {error}
            </Banner>
          ) : loading && projects === null ? (
            <p className="border px-4 py-8 text-center font-mono text-body text-muted-foreground" role="status">Loading projects…</p>
          ) : !projects || projects.length === 0 ? (
            <div className="border px-5 py-10 text-center">
              <p className="text-body text-muted-foreground">No projects yet. Create one to keep shared files for your missions and runs.</p>
              <Button size="sm" variant="primary" className="mt-4" onClick={() => { setCreateError(null); setCreating(true); }}>
                <Plus aria-hidden /> Create project
              </Button>
            </div>
          ) : (
            <ul className="border">
              {projects.map((p) => (
                <li key={p.id} className="border-b bg-background last:border-b-0 hover:bg-accent/40">
                  <a href={`#/projects/${encodeURIComponent(p.id)}`} className="block px-4 py-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-lead font-semibold">{p.name}</span>
                      <Chip>{p.slug}</Chip>
                      <span className="ml-auto font-mono text-label text-muted-foreground">{when(p.created_at)}</span>
                    </div>
                    {p.description && <p className="mt-1 line-clamp-2 text-body text-muted-foreground">{p.description}</p>}
                    <p className="mt-2 font-mono text-label text-muted-foreground">{p.folder}</p>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <Dialog
        open={creating}
        onClose={closeCreate}
        title="New project"
        description="Create a persistent local folder that runs and missions can share."
        footer={
          <>
            <Button size="sm" onClick={closeCreate} disabled={saving}>Cancel</Button>
            <Button size="sm" variant="primary" type="submit" form="create-project-form" disabled={saving || !name.trim()}>
              {saving ? "Creating…" : "Create project"}
            </Button>
          </>
        }
      >
        <form id="create-project-form" onSubmit={submitCreate} className="flex flex-col gap-4">
          <Field label="Name" required>
            <Input
              autoFocus
              value={name}
              onChange={(e) => { setName(e.target.value); createKey.current = null; }}
              placeholder="Q3 launch plan"
            />
          </Field>
          <Field label="Slug" optional note="Lowercase letters, numbers, and hyphens. Generated from the name if blank.">
            <Input
              value={slug}
              onChange={(e) => { setSlug(e.target.value); createKey.current = null; }}
              placeholder="q3-launch-plan"
            />
          </Field>
          <Field label="Description" optional>
            <Textarea
              rows={3}
              value={description}
              onChange={(e) => { setDescription(e.target.value); createKey.current = null; }}
              placeholder="Shared deliverables, research notes, and assets for this project."
            />
          </Field>
          {createError && <Banner tone="error">{createError}</Banner>}
        </form>
      </Dialog>
    </section>
  );
}

function ProjectDetail({ v2, projectId, agentName, go }: { v2: Client; projectId: string; agentName: (id: string) => string; go: (hash: string) => void }) {
  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<RunFile[]>([]);
  const [missions, setMissions] = useState<MissionSummary[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [tab, setTab] = useState<ProjectTab>("files");
  const [showHidden, setShowHidden] = useState(false);
  const [open, setOpen] = useState<{ file: RunFile; text: string | null; notice?: string } | null>(null);
  const readSeq = useRef(0);
  const asked = useRef(0);

  const load = useCallback(async () => {
    const n = ++asked.current;
    setLoading(true);
    setError(null);
    try {
      const [proj, fileRes, missionRes, runRes] = await Promise.all([
        v2.getProject(projectId),
        v2.listProjectFiles(projectId),
        v2.listMissions(projectId).catch(() => ({ missions: [], teams_enabled: false })),
        v2.listRuns(50, null, { label: `project_id:${projectId}` }).catch(() => ({ runs: [], next_cursor: null })),
      ]);
      if (n !== asked.current) return;
      setProject(proj);
      setFiles(fileRes.files);
      setMissions(missionRes.missions);
      setRuns(runRes.runs);
    } catch (e) {
      if (n === asked.current) setError(problemOf(e));
    } finally {
      if (n === asked.current) setLoading(false);
    }
  }, [v2, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openFile = (file: RunFile) => {
    const seq = ++readSeq.current;
    const kind = viewKind(file);
    const src = v2.projectFileUrl(projectId, file.path);
    if ((isMedia(kind) || embedKind(file.path) === "pdf") && src !== undefined) {
      setOpen({ file, text: null });
      return;
    }
    setOpen({ file, text: null });
    v2.readProjectFile(projectId, file.path).then(
      (text) => {
        if (seq === readSeq.current) setOpen({ file, text });
      },
      (err) => {
        if (seq === readSeq.current) setOpen({ file, text: null, notice: unshownFile(err) });
      },
    );
  };

  const closeFile = () => {
    ++readSeq.current;
    setOpen(null);
  };

  const visibleCount = listedFiles(files, showHidden).length;
  const activityCount = missions.length + runs.length;

  return (
    <section className="flex h-full min-h-0 flex-col">
      <nav className={cn(pageToolbarClass, "caps min-w-0 gap-2 px-5 text-label text-muted-foreground md:px-8")} aria-label="Breadcrumb">
        <button type="button" aria-label="Back to projects" title="Back" onClick={() => go("#/projects")} className="-m-1.5 shrink-0 p-1.5 hover:text-foreground">
          <ArrowLeft className="size-3.5" aria-hidden />
        </button>
        <a href="#/projects" className="-my-1 truncate py-1 hover:text-foreground hover:underline">Projects</a>
        <span aria-hidden>/</span>
        <span className="truncate text-foreground">{project?.name ?? projectId}</span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button size="icon" aria-label="Refresh project" disabled={loading} onClick={() => void load()}>
            <RefreshCw className="size-4" aria-hidden />
          </Button>
          <a href={`#/missions?project=${encodeURIComponent(projectId)}`} className={buttonVariants({ variant: "primary", size: "sm" })}>
            <MissionsIcon size={14} /> Start mission
          </a>
        </div>
      </nav>

      {error ? (
        <div className="p-5 md:p-8">
          <Banner tone="error" actions={<Button size="xs" onClick={() => void load()}>Retry</Button>}>
            Could not load project: {error}
          </Banner>
        </div>
      ) : loading && !project ? (
        <p className="p-8 text-center font-mono text-body text-muted-foreground" role="status">Loading project…</p>
      ) : project ? (
        <>
          <div className="border-b px-5 py-4 md:px-8">
            <h1 className="text-2xl font-semibold leading-tight">{project.name}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-small text-muted-foreground">
              <Chip>{project.slug}</Chip>
              <span className="font-mono">{project.folder}</span>
              <span className="font-mono">Created {when(project.created_at)}</span>
            </div>
            {project.description && <p className="mt-2 max-w-prose text-body text-muted-foreground">{project.description}</p>}
          </div>

          <Tabs
            id="project-detail"
            label="Project sections"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "files", label: `Files ${visibleCount}` },
              { id: "activity", label: `Missions & runs ${activityCount}` },
            ]}
          />

          <div className="min-h-0 flex-1 overflow-auto px-5 py-6 md:px-8">
            <div className="mx-auto max-w-page" {...tabPanelProps("project-detail", tab)}>
              {tab === "files" ? (
                files.length === 0 ? (
                  <div className="border px-5 py-10 text-center">
                    <p className="font-mono text-body text-muted-foreground">
                      No files in this project yet. Start a mission or run attached to this project and write files under <code className="text-foreground">project/</code>.
                    </p>
                  </div>
                ) : (
                  <RunFiles files={files} onOpen={openFile} showHidden={showHidden} onShowHidden={setShowHidden} />
                )
              ) : (
                <div className="flex flex-col gap-6">
                  <div>
                    <p className="caps mb-2 text-label text-muted-foreground">Missions · {missions.length}</p>
                    {missions.length === 0 ? (
                      <p className="border px-4 py-6 text-center font-mono text-body text-muted-foreground">No missions attached to this project yet.</p>
                    ) : (
                      <ul className="border">
                        {missions.map((m) => (
                          <li key={m.id} className="border-b last:border-b-0 hover:bg-accent/40">
                            <a href={`#/missions/${encodeURIComponent(m.id)}`} className="flex flex-wrap items-center gap-3 px-4 py-3">
                              <span className="min-w-0 flex-1 truncate font-semibold text-body">{m.title}</span>
                              <StatusBadge run={{ ...m.run, kind: "agentic" }} />
                              <span className="font-mono text-label text-muted-foreground">
                                {m.team.workers === 0 && !runEnded(m.status) ? "Team lead planning" : `${m.team.workers} specialist ${m.team.workers === 1 ? "agent" : "agents"}`}
                              </span>
                              <span className="font-mono text-label text-muted-foreground">{when(m.created_at)}</span>
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div>
                    <p className="caps mb-2 text-label text-muted-foreground">Runs · {runs.length}</p>
                    {runs.length === 0 ? (
                      <p className="border px-4 py-6 text-center font-mono text-body text-muted-foreground">No runs attached to this project yet.</p>
                    ) : (
                      <ul className="border">
                        {runs.map((r) => (
                          <li key={r.run_id} className="border-b last:border-b-0 hover:bg-accent/40">
                            <a href={`#/runs/${encodeURIComponent(r.run_id)}`} className="flex flex-wrap items-center gap-3 px-4 py-3">
                              <span className="min-w-0 flex-1 truncate text-body">{runTitle(r)}</span>
                              <StatusBadge run={r} />
                              <span className="font-mono text-label text-muted-foreground">{agentName(r.agent_id) || r.agent_id}</span>
                              <span className="font-mono text-label text-muted-foreground">{when(r.created_at)}</span>
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {open && (
            <ArtifactViewer
              file={open.file}
              text={open.text}
              notice={open.notice}
              onClose={closeFile}
              files={files}
              onOpen={openFile}
              src={v2.projectFileUrl(projectId, open.file.path)}
            />
          )}
        </>
      ) : null}
    </section>
  );
}
