import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectsPage } from "@/components/ProjectsPage";
import type { Client } from "@/lib/client";
import type { MissionSummary, Project, Run } from "@/lib/v2";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const until = async <T,>(read: () => T | null | undefined | false): Promise<T> => {
  for (let i = 0; i < 80; i++) {
    const got = read();
    if (got) return got;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  throw new Error(`Timed out waiting. Page: ${document.body.textContent?.slice(0, 500)}`);
};

const projectFixture: Project = {
  id: "atlas",
  slug: "atlas",
  name: "Atlas",
  description: "Shared Atlas deliverables",
  folder: "projects/atlas",
  created_at: "2026-11-18T10:00:00Z",
  updated_at: "2026-11-18T10:00:00Z",
};

const missionFixture: MissionSummary = {
  id: "run-m1",
  run_id: "run-m1",
  title: "Atlas Plan",
  goal: "Write the plan",
  project_id: "atlas",
  project_name: "Atlas",
  lead_agent_id: "team-lead",
  status: "completed",
  state: "idle",
  created_at: "2026-11-18T10:05:00Z",
  updated_at: "2026-11-18T10:10:00Z",
  ended_at: "2026-11-18T10:10:00Z",
  team: { workers: 1 },
  cost: { usd: 0.12, basis: "estimate", charge_state: null, cap_usd: null },
  run: {
    run_id: "run-m1",
    agent_id: "team-lead",
    agent_version: 1,
    revision: "rev-1",
    kind: "agentic",
    sha: null,
    status: "completed",
    state: "idle",
    title: "Atlas Plan",
    created_at: "2026-11-18T10:05:00Z",
    ended_at: "2026-11-18T10:10:00Z",
    archived_at: null,
    cost: { usd: 0.12, basis: "estimate", charge_state: null, cap_usd: null },
  },
};

const runFixture = {
  run_id: "run-r1",
  agent_id: "writer",
  agent_version: 1,
  revision: "rev-1",
  kind: "agentic",
  sha: null,
  status: "completed",
  state: "idle",
  title: "Draft outline",
  created_at: "2026-11-18T10:02:00Z",
  updated_at: "2026-11-18T10:03:00Z",
  ended_at: "2026-11-18T10:03:00Z",
  result: null,
  error: null,
  cost: { usd: 0.05, basis: "estimate", charge_state: null, cap_usd: null },
  archived_at: null,
} as Run;

function makeClient(over: Partial<Record<keyof Client, unknown>> = {}): Client {
  const base = {
    listProjects: vi.fn(async () => ({ projects: [projectFixture] })),
    createProject: vi.fn(async (body: { name: string; slug?: string }) => ({
      ...projectFixture,
      id: body.slug ?? "new-project",
      slug: body.slug ?? "new-project",
      name: body.name,
    })),
    getProject: vi.fn(async () => projectFixture),
    listProjectFiles: vi.fn(async () => ({
      project_id: "atlas",
      files: [{ path: "notes/brief.md", size_bytes: 24, modified_at: "2026-11-18T10:01:00Z", content_type: "text/markdown" }],
      complete: true,
      truncated: false,
    })),
    readProjectFile: vi.fn(async () => "# Atlas Brief\nReady."),
    projectFileUrl: vi.fn((id: string, path: string) => `/v2/projects/${id}/files/${path}`),
    listMissions: vi.fn(async () => ({ missions: [missionFixture], teams_enabled: true })),
    listRuns: vi.fn(async () => ({ runs: [runFixture], next_cursor: null })),
  };
  return new Proxy({ ...base, ...over }, {
    get: (held, key) => (key in held ? held[key as keyof typeof held] : async () => null),
  }) as unknown as Client;
}

const setValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("ProjectsPage", () => {
  it("lists projects and creates a new project via the dialog", async () => {
    const createProject = vi.fn(async () => ({ ...projectFixture, id: "apollo", slug: "apollo", name: "Apollo" }));
    const go = vi.fn();
    const v2 = makeClient({ createProject });

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<ProjectsPage v2={v2} agentName={(id) => id} go={go} />));

    await until(() => document.body.textContent?.includes("Atlas"));
    expect(document.body.textContent).toContain("projects/atlas");

    const newBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("New project"))!;
    await act(async () => newBtn.click());
    const dialog = await until(() => document.querySelector('[role="dialog"]'));
    const inputs = [...dialog.querySelectorAll("input")];
    await setValue(inputs[0]!, "Apollo");
    await setValue(inputs[1]!, "apollo");

    const submit = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Create project")!;
    await act(async () => submit.click());

    expect(createProject).toHaveBeenCalledWith({ name: "Apollo", slug: "apollo" }, expect.any(String));
    expect(go).toHaveBeenCalledWith("#/projects/apollo");
  });

  it("renders project files, opens the file viewer, and shows project missions and runs", async () => {
    const readProjectFile = vi.fn(async () => "# Atlas Brief\nReady.");
    const v2 = makeClient({ readProjectFile });

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<ProjectsPage v2={v2} projectId="atlas" agentName={(id) => (id === "writer" ? "Writer" : id)} go={vi.fn()} />));

    await until(() => document.body.textContent?.includes("notes/brief.md"));
    const startMissionLink = [...document.querySelectorAll("a")].find((a) => a.getAttribute("href") === "#/missions?project=atlas");
    expect(startMissionLink).toBeDefined();

    // Open file in ArtifactViewer.
    const fileBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("notes/brief.md"))!;
    await act(async () => fileBtn.click());
    await until(() => document.body.textContent?.includes("Atlas Brief"));
    expect(readProjectFile).toHaveBeenCalledWith("atlas", "notes/brief.md");

    // Close viewer and switch to Missions & runs tab.
    const closeBtn = document.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
    await act(async () => closeBtn.click());

    const activityTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.includes("Missions & runs")) as HTMLElement;
    await act(async () => activityTab.click());
    await until(() => document.body.textContent?.includes("Atlas Plan"));
    expect(document.body.textContent).toContain("Draft outline");
    expect(document.body.textContent).toContain("Writer");
  });
});
