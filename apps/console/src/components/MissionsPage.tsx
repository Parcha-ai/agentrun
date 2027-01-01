import { FolderKanban, Play, Plus, RefreshCw, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FieldInput } from "@/components/FieldInput";
import { MissionsIcon } from "@/components/MissionsIcon";
import { StatusBadge } from "@/components/StatusBadge";
import { Banner, Button, Chip, ConfirmDialog, Field, Input, Picker, Segmented, Textarea, pageTitleClass, pageToolbarClass, type PickerOption } from "@/components/ui";
import { allPages, type Client, problemOf } from "@/lib/client";
import { cost, runEnded, when } from "@/lib/format";
import { uuid } from "@/lib/idempotency";
import { agentInputOf, fieldLabel, fieldValues, runStartText } from "@/lib/inputForm";
import { exampleHint, exampleInput, startBody } from "@/lib/runStart";
import type { ParameterText } from "@/lib/templatePackages";
import { cn } from "@/lib/utils";
import type { Agent, MissionSummary, Project } from "@/lib/v2";

type ComposerMode = "mission" | "single";

const COMPOSER_MODES = [
  { value: "mission", label: "Mission" },
  { value: "single", label: "Single run" },
] as const;

const ALL_PROJECTS = "";

/** Team worker count label shown on each mission row. */
function teamWords(m: MissionSummary): string {
  const n = m.team.workers;
  const waiting = m.team.waiting ?? 0;
  if (n === 0) return runEnded(m.status) ? "0 specialist agents" : "Team lead planning";
  const base = `${n} specialist ${n === 1 ? "agent" : "agents"}`;
  return waiting > 0 ? `${base} · ${waiting} waiting` : base;
}

/** Whether a mission still has active lead work, open specialist agents, or a pending wake. */
function missionStoppable(m: MissionSummary): boolean {
  return !runEnded(m.status) || m.team.workers > 0 || !!m.wake;
}

/** Parse an optional spend cap text field into a positive USD number or an error message. */
function parseCap(raw: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return { error: "Spend cap must be a positive number." };
  return { value: n };
}

/** Missions index and launcher: start a team mission (lead agent + specialist agents) or a single agent run, filter by
 *  project, and open any mission directly on the native Team view. */
export function MissionsPage({ v2, initialProject, go }: { v2: Client; initialProject?: string; go: (hash: string) => void }) {
  const [filterProject, setFilterProject] = useState(initialProject ?? ALL_PROJECTS);
  const [missions, setMissions] = useState<MissionSummary[] | null>(null);
  const [teamsEnabled, setTeamsEnabled] = useState<boolean | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [composerOpen, setComposerOpen] = useState(true);
  const [mode, setMode] = useState<ComposerMode>("mission");
  const [goal, setGoal] = useState("");
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState(initialProject ?? ALL_PROJECTS);
  const [agentId, setAgentId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [fieldText, setFieldText] = useState<ParameterText>({});
  const [jsonText, setJsonText] = useState("");
  const [capInput, setCapInput] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [stopping, setStopping] = useState<MissionSummary | null>(null);
  const [stopBusy, setStopBusy] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  const goalRef = useRef<HTMLTextAreaElement>(null);
  const submitKey = useRef<string | null>(null);
  const stopKey = useRef<{ id: string; key: string } | null>(null);
  const asked = useRef(0);

  useEffect(() => {
    const next = initialProject ?? ALL_PROJECTS;
    setFilterProject(next);
    if (next) setProjectId(next);
  }, [initialProject]);

  const load = useCallback(async (projectFilter: string) => {
    const n = ++asked.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [missionRes, projectRes, agentList] = await Promise.all([
        v2.listMissions(projectFilter || undefined),
        v2.listProjects().catch(() => ({ projects: [] })),
        allPages((cursor) => v2.listAgents({ archived: false, cursor }), (p) => p.agents).catch(() => []),
      ]);
      if (n !== asked.current) return;
      setMissions(missionRes.missions);
      setTeamsEnabled(missionRes.teams_enabled);
      setProjects(projectRes.projects);
      const active = agentList.filter((a) => !a.archived_at);
      setAgents(active);
      setAgentId((held) => (held && active.some((a) => a.agent_id === held) ? held : (active[0]?.agent_id ?? "")));
    } catch (e) {
      if (n === asked.current) setLoadError(problemOf(e));
    } finally {
      if (n === asked.current) setLoading(false);
    }
  }, [v2]);

  useEffect(() => {
    void load(filterProject);
  }, [load, filterProject]);

  const filterOptions: PickerOption[] = useMemo(
    () => [{ value: ALL_PROJECTS, label: "All projects" }, ...projects.map((p) => ({ value: p.id, label: p.name, description: p.slug }))],
    [projects],
  );

  const composerProjectOptions: PickerOption[] = useMemo(
    () => [{ value: ALL_PROJECTS, label: "No project" }, ...projects.map((p) => ({ value: p.id, label: p.name, description: p.slug }))],
    [projects],
  );

  const agentOptions: PickerOption[] = useMemo(
    () => agents.map((a) => ({ value: a.agent_id, label: a.definition.name ?? a.agent_id, description: a.agent_id })),
    [agents],
  );

  const selectedAgent = useMemo(() => agents.find((a) => a.agent_id === agentId), [agents, agentId]);
  const selectedKind: "agentic" | "workflow" = selectedAgent?.kind === "workflow" ? "workflow" : "agentic";
  const schemaKey = selectedKind === "agentic" ? JSON.stringify(selectedAgent?.definition.input_schema ?? null) : "null";
  const inputShape = useMemo(
    () => (selectedKind === "agentic" ? agentInputOf(JSON.parse(schemaKey)) : null),
    [selectedKind, schemaKey],
  );
  const typedForm = inputShape?.kind === "fields" ? inputShape.form : null;
  const jsonInputMode = selectedKind === "workflow" || inputShape?.kind === "json";
  const jsonExample = useMemo(
    () => (selectedKind === "workflow" ? exampleInput(selectedAgent?.definition.workflow) : inputShape?.kind === "json" ? inputShape.example : null),
    [selectedKind, selectedAgent, inputShape],
  );

  useEffect(() => {
    setFieldText(typedForm ? runStartText(typedForm) : {});
  }, [agentId, schemaKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setJsonText(jsonExample?.text ?? "{}");
  }, [agentId, jsonExample?.text]);

  const changeFilter = (next: string) => {
    setFilterProject(next);
    go(next ? `#/missions?project=${encodeURIComponent(next)}` : "#/missions");
  };

  const resetKey = () => {
    submitKey.current = null;
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const key = submitKey.current ?? uuid();
    submitKey.current = key;
    if (mode === "mission") {
      const parsedCap = parseCap(capInput);
      if (parsedCap.error) {
        setSubmitError(parsedCap.error);
        return;
      }
      const trimmedGoal = goal.trim();
      if (!trimmedGoal) return;
      setSubmitting(true);
      try {
        const created = await v2.createMission(
          {
            goal: trimmedGoal,
            ...(title.trim() ? { title: title.trim() } : {}),
            ...(projectId ? { project_id: projectId } : {}),
            ...(parsedCap.value !== undefined ? { max_cost_usd: parsedCap.value } : {}),
          },
          key,
        );
        submitKey.current = null;
        go(`#/missions/${encodeURIComponent(created.id)}`);
      } catch (err) {
        setSubmitError(problemOf(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!agentId) return;
    const built = startBody(selectedKind, {
      text: jsonInputMode ? jsonText : prompt,
      maxCostUsd: selectedKind === "workflow" ? "" : capInput,
      ...(typedForm ? { typed: { fields: fieldValues(typedForm, fieldText), contentRequired: typedForm.contentRequired } } : {}),
      ...(inputShape?.kind === "json" ? { json: true } : {}),
    });
    if (!built.ok) {
      setSubmitError(built.message);
      return;
    }
    setSubmitting(true);
    try {
      const started = await v2.startRun(
        agentId,
        {
          ...built.body,
          ...(projectId ? { project_id: projectId } : {}),
        },
        key,
      );
      submitKey.current = null;
      go(`#/runs/${encodeURIComponent(started.run.run_id)}`);
    } catch (err) {
      setSubmitError(problemOf(err));
    } finally {
      setSubmitting(false);
    }
  };

  const confirmStop = async () => {
    if (!stopping) return;
    const key = stopKey.current?.id === stopping.id ? stopKey.current.key : uuid();
    stopKey.current = { id: stopping.id, key };
    setStopBusy(true);
    setStopError(null);
    try {
      await v2.stopMission(stopping.id, { idempotencyKey: key });
      stopKey.current = null;
      setStopping(null);
      await load(filterProject);
    } catch (err) {
      setStopError(problemOf(err));
      setStopping(null);
    } finally {
      setStopBusy(false);
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className={cn(pageToolbarClass, "flex-wrap gap-2 px-5 md:px-8")}>
        <h1 className={pageTitleClass}><MissionsIcon size={16} /> Missions</h1>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Picker
            label="Filter missions by project"
            value={filterProject}
            onChange={changeFilter}
            options={filterOptions}
            small
            steady
          />
          <Button size="icon" aria-label="Refresh missions" disabled={loading} onClick={() => void load(filterProject)}>
            <RefreshCw className="size-4" aria-hidden />
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setComposerOpen(true);
              requestAnimationFrame(() => goalRef.current?.focus());
            }}
          >
            <Plus aria-hidden /> New mission
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-5 py-6 md:px-8">
        <div className="mx-auto flex max-w-page flex-col gap-6">
          {teamsEnabled === false && (
            <Banner tone="warning" title="Native teams are off on this server">
              Start the server with <code className="font-mono text-foreground">AGENTRUN_RUN_WAKES=1 AGENTRUN_RUN_TEAMS=1</code> to launch missions with a lead agent and specialist agents. Single run mode is still available below.
            </Banner>
          )}

          {composerOpen && (
            <form onSubmit={onSubmit} className="border bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
                <div>
                  <h2 className="text-lead font-semibold">{mode === "mission" ? "Start a mission" : "Start a single run"}</h2>
                  <p className="mt-1 text-small text-muted-foreground">
                    {mode === "mission"
                      ? "AgentRun spins up a team with a lead agent and specialist agents. Watch them work and steer the mission with the team lead until the goal is done."
                      : "Start one run of a chosen agent, optionally attached to a shared project folder."}
                  </p>
                </div>
                <Segmented
                  label="Composer mode"
                  name="mission-composer-mode"
                  size="sm"
                  value={mode}
                  onChange={(next) => {
                    setMode(next);
                    setSubmitError(null);
                    resetKey();
                  }}
                  options={COMPOSER_MODES}
                />
              </div>

              <div className="mt-4 flex flex-col gap-4">
                {mode === "mission" ? (
                  <>
                    <Field label="Goal" required>
                      <Textarea
                        ref={goalRef}
                        rows={3}
                        value={goal}
                        onChange={(e) => {
                          setGoal(e.target.value);
                          resetKey();
                        }}
                        placeholder="Describe the goal you want the lead agent and specialist agents to complete..."
                      />
                    </Field>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Title" optional>
                        <Input
                          value={title}
                          onChange={(e) => {
                            setTitle(e.target.value);
                            resetKey();
                          }}
                          placeholder="Derived from the goal if blank"
                        />
                      </Field>
                      <Field
                        label="Project"
                        optional
                        aside={<a href="#/projects" className="caps text-label text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">Manage projects</a>}
                      >
                        <Picker
                          label="Mission project"
                          value={projectId}
                          onChange={(next) => {
                            setProjectId(next);
                            resetKey();
                          }}
                          options={composerProjectOptions}
                        />
                      </Field>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Agent" required>
                        <Picker
                          label="Agent"
                          value={agentId}
                          onChange={(next) => {
                            setAgentId(next);
                            resetKey();
                          }}
                          options={agentOptions}
                          placeholder={agents.length === 0 ? "No active agents" : "Choose an agent"}
                          disabled={agents.length === 0}
                        />
                      </Field>
                      <Field
                        label="Project"
                        optional
                        aside={<a href="#/projects" className="caps text-label text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">Manage projects</a>}
                      >
                        <Picker
                          label="Run project"
                          value={projectId}
                          onChange={(next) => {
                            setProjectId(next);
                            resetKey();
                          }}
                          options={composerProjectOptions}
                        />
                      </Field>
                    </div>
                    {jsonInputMode ? (
                      <Field
                        label="Input (JSON)"
                        required
                        note={jsonExample ? exampleHint(jsonExample, "start", selectedKind === "workflow" ? "workflow" : "agent") : "JSON input for this run."}
                      >
                        <Textarea
                          className="font-mono"
                          rows={5}
                          value={jsonText}
                          onChange={(e) => {
                            setJsonText(e.target.value);
                            resetKey();
                          }}
                          placeholder="{}"
                        />
                      </Field>
                    ) : typedForm ? (
                      <>
                        <Field label="Prompt" required={typedForm.contentRequired} optional={!typedForm.contentRequired}>
                          <Textarea
                            rows={3}
                            value={prompt}
                            onChange={(e) => {
                              setPrompt(e.target.value);
                              resetKey();
                            }}
                            placeholder={typedForm.contentRequired ? "What should this agent work on?" : "Optional message alongside the fields below"}
                          />
                        </Field>
                        <div className="grid gap-4 sm:grid-cols-2">
                          {typedForm.fields.map(([key, spec]) => (
                            <FieldInput
                              key={key}
                              field={spec}
                              label={fieldLabel(key, spec)}
                              help={spec.description}
                              value={fieldText[key] ?? ""}
                              onChange={(val) => {
                                setFieldText((was) => ({ ...was, [key]: val }));
                                resetKey();
                              }}
                            />
                          ))}
                        </div>
                      </>
                    ) : (
                      <Field label="Prompt" required>
                        <Textarea
                          rows={3}
                          value={prompt}
                          onChange={(e) => {
                            setPrompt(e.target.value);
                            resetKey();
                          }}
                          placeholder="What should this agent work on?"
                        />
                      </Field>
                    )}
                  </>
                )}

                <div className="flex flex-wrap items-end justify-between gap-4">
                  {!(mode === "single" && selectedKind === "workflow") ? (
                    <Field label="Spend cap (USD)" optional className="w-48">
                      <Input
                        inputMode="decimal"
                        value={capInput}
                        onChange={(e) => {
                          setCapInput(e.target.value);
                          resetKey();
                        }}
                        placeholder="No cap"
                      />
                    </Field>
                  ) : <span />}

                  <div className="flex items-center gap-2">
                    <Button type="button" size="sm" variant="ghost" onClick={() => setComposerOpen(false)}>Hide</Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="md"
                      disabled={
                        submitting
                        || (mode === "mission"
                          ? teamsEnabled === false || !goal.trim()
                          : !agentId || (jsonInputMode ? !jsonText.trim() : typedForm ? typedForm.contentRequired && !prompt.trim() : !prompt.trim()))
                      }
                    >
                      {mode === "mission" ? <MissionsIcon size={14} /> : <Play aria-hidden />}
                      {submitting
                        ? (mode === "mission" ? "Starting mission…" : "Starting run…")
                        : (mode === "mission" ? "Start mission" : "Start run")}
                    </Button>
                  </div>
                </div>

                {submitError && <Banner tone="error">{submitError}</Banner>}
              </div>
            </form>
          )}

          {stopError && <Banner tone="error">{stopError}</Banner>}

          <section aria-label="Missions list">
            <div className="mb-3 flex items-center justify-between gap-3">
              <p className="caps text-label text-muted-foreground">
                {missions ? `${missions.length} ${missions.length === 1 ? "mission" : "missions"}` : "Missions"}
                {filterProject ? ` · project ${filterProject}` : ""}
              </p>
              {!composerOpen && (
                <Button size="xs" onClick={() => setComposerOpen(true)}>Show composer</Button>
              )}
            </div>

            {loadError ? (
              <Banner tone="error" actions={<Button size="xs" onClick={() => void load(filterProject)}>Retry</Button>}>
                Could not load missions: {loadError}
              </Banner>
            ) : loading && missions === null ? (
              <p className="border px-4 py-8 text-center font-mono text-body text-muted-foreground" role="status">Loading missions…</p>
            ) : !missions || missions.length === 0 ? (
              <div className="border px-5 py-10 text-center">
                <p className="text-body text-muted-foreground">
                  {filterProject
                    ? `No missions in project ${filterProject} yet.`
                    : "No missions yet. Start one above to spin up a team with a lead agent and specialist agents."}
                </p>
              </div>
            ) : (
              <ul className="border">
                {missions.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-4 border-b bg-background px-4 py-3.5 last:border-b-0 hover:bg-accent/40">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={`#/missions/${encodeURIComponent(m.id)}`}
                          className="min-w-0 truncate text-lead font-semibold hover:underline"
                        >
                          {m.title}
                        </a>
                        <StatusBadge run={{ ...m.run, kind: "agentic" }} />
                        {m.project_id && (
                          <a
                            href={`#/projects/${encodeURIComponent(m.project_id)}`}
                            className="inline-flex max-w-full"
                            title={`Project: ${m.project_name ?? m.project_id}`}
                          >
                            <Chip className="max-w-full">
                              <FolderKanban className="size-3 shrink-0" aria-hidden />
                              <span className="truncate">{m.project_name ?? m.project_id}</span>
                            </Chip>
                          </a>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 text-body text-muted-foreground">{m.goal}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-label text-muted-foreground">
                        <span>{teamWords(m)}</span>
                        <span>·</span>
                        <span>{cost(m.cost, { ended: runEnded(m.status), queued: m.status === "queued" })}</span>
                        <span>·</span>
                        <span>{when(m.created_at)}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {missionStoppable(m) && (
                        <Button size="xs" onClick={() => setStopping(m)}>
                          <Square aria-hidden /> Stop
                        </Button>
                      )}
                      <Button size="xs" onClick={() => go(`#/missions/${encodeURIComponent(m.id)}`)}>
                        Open team
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={stopping !== null}
        title="Stop this mission?"
        confirm="Stop mission"
        busy={stopBusy}
        onConfirm={() => void confirmStop()}
        onCancel={() => setStopping(null)}
      >
        The team lead and all specialist agents stop, and none of them wakes by itself any more. You can still write to the team lead.
      </ConfirmDialog>
    </section>
  );
}
