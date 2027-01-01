import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { route } from "@/App";
import { MissionsPage } from "@/components/MissionsPage";
import type { Client } from "@/lib/client";
import type { Agent, MissionDetail, MissionSummary, Project, Run } from "@/lib/v2";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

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
  description: "Shared Atlas workspace",
  folder: "projects/atlas",
  created_at: "2026-11-18T10:00:00Z",
  updated_at: "2026-11-18T10:00:00Z",
};

const missionFixture: MissionSummary = {
  id: "run-mission-1",
  run_id: "run-mission-1",
  title: "Ship Atlas docs",
  goal: "Coordinate specialist agents to produce the Atlas launch docs.",
  project_id: "atlas",
  project_name: "Atlas",
  lead_agent_id: "team-lead",
  status: "working",
  state: "working",
  created_at: "2026-11-18T10:05:00Z",
  updated_at: "2026-11-18T10:06:00Z",
  ended_at: null,
  team: { workers: 2 },
  cost: { usd: 0.42, basis: "estimate", charge_state: null, cap_usd: null },
  run: {
    run_id: "run-mission-1",
    agent_id: "team-lead",
    agent_version: 1,
    revision: "rev-1",
    kind: "agentic",
    sha: null,
    status: "working",
    state: "working",
    title: "Ship Atlas docs",
    created_at: "2026-11-18T10:05:00Z",
    ended_at: null,
    archived_at: null,
    cost: { usd: 0.42, basis: "estimate", charge_state: null, cap_usd: null },
    team: { workers: 2 },
  },
};

const agentFixture = {
  agent_id: "writer",
  kind: "agentic",
  revision: "rev-1",
  archived_at: null,
  definition: { name: "Writer", instructions: "Write." },
} as unknown as Agent;

function makeClient(over: Partial<Record<keyof Client, unknown>> = {}): Client {
  const base = {
    listMissions: vi.fn(async () => ({ missions: [missionFixture], teams_enabled: true })),
    listProjects: vi.fn(async () => ({ projects: [projectFixture] })),
    listAgents: vi.fn(async () => ({ agents: [agentFixture], next_cursor: null })),
    createMission: vi.fn(async (body: { goal: string }) => ({ ...missionFixture, id: "run-new-mission", run_id: "run-new-mission", goal: body.goal }) as unknown as MissionDetail),
    startRun: vi.fn(async () => ({ run: { run_id: "run-single-1" } as Run, status: 202 })),
    stopMission: vi.fn(async () => ({ id: "run-mission-1", run_id: "run-mission-1", stopped: true, status: "stopped", state: "idle" })),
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

describe("Missions routing and page", () => {
  it("routes #/missions, #/missions/:id, #/projects, and #/projects/:id without colliding with #/mission", () => {
    expect(route("#/mission")).toEqual({ section: "mission" });
    expect(route("#/missions")).toEqual({ section: "missions" });
    expect(route("#/missions?project=atlas")).toEqual({ section: "missions", missionProject: "atlas" });
    expect(route("#/missions/run-42")).toEqual({ section: "missions", missionId: "run-42" });
    expect(route("#/projects")).toEqual({ section: "projects" });
    expect(route("#/projects/atlas")).toEqual({ section: "projects", projectId: "atlas" });
  });

  it("renders missions with team lead / specialist wording, starts a mission, and stops a mission after confirmation", async () => {
    const createMission = vi.fn(async () => ({ ...missionFixture, id: "run-new", run_id: "run-new" }) as unknown as MissionDetail);
    const stopMission = vi.fn(async () => ({ id: "run-mission-1", run_id: "run-mission-1", stopped: true, status: "stopped", state: "idle" }));
    const go = vi.fn();
    const v2 = makeClient({ createMission, stopMission });

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<MissionsPage v2={v2} go={go} />));

    await until(() => document.body.textContent?.includes("Ship Atlas docs"));
    expect(document.body.textContent).toContain("lead agent");
    expect(document.body.textContent).toContain("specialist agents");
    expect(document.body.textContent).toContain("team lead");
    expect(document.body.textContent).toContain("2 specialist agents");
    expect(document.body.textContent).not.toMatch(/commander|mission control/i);

    // Launch a mission from the Mission composer mode.
    const goalBox = document.querySelector("textarea")!;
    await setValue(goalBox, "Audit API routes");
    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start mission"))!;
    await act(async () => submitBtn.click());
    expect(createMission).toHaveBeenCalledWith(expect.objectContaining({ goal: "Audit API routes" }), expect.any(String));
    expect(go).toHaveBeenCalledWith("#/missions/run-new");

    // Stop an existing mission through ConfirmDialog.
    const stopBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop")!;
    await act(async () => stopBtn.click());
    const dialog = await until(() => document.querySelector('[role="dialog"]'));
    const confirmBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop mission")!;
    await act(async () => confirmBtn.click());
    expect(stopMission).toHaveBeenCalledWith("run-mission-1", { idempotencyKey: expect.any(String) });
  });

  it("shows a warning when native teams are off and allows launching a single run", async () => {
    const startRun = vi.fn(async () => ({ run: { run_id: "run-single-9" } as Run, status: 202 }));
    const go = vi.fn();
    const v2 = makeClient({
      listMissions: vi.fn(async () => ({ missions: [], teams_enabled: false })),
      startRun,
    });

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<MissionsPage v2={v2} initialProject="atlas" go={go} />));

    await until(() => document.body.textContent?.includes("Native teams are off"));
    const missionSubmit = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start mission")) as HTMLButtonElement;
    expect(missionSubmit.disabled).toBe(true);

    // Switch to Single run mode and launch a run attached to project atlas.
    const singleRadio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((r) => r.value === "single")!;
    await act(async () => singleRadio.click());
    const promptBox = document.querySelector("textarea")!;
    await setValue(promptBox, "Summarize project notes");
    const runSubmit = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start run"))!;
    await act(async () => runSubmit.click());

    expect(startRun).toHaveBeenCalledWith(
      "writer",
      { input: { content: "Summarize project notes" }, project_id: "atlas" },
      expect.any(String),
    );
    expect(go).toHaveBeenCalledWith("#/runs/run-single-9");
  });

  it("supports structured input_schema agents and workflow agents in Single run mode", async () => {
    const structuredAgent = {
      agent_id: "invoice-check",
      kind: "agentic",
      revision: "rev-1",
      archived_at: null,
      definition: {
        name: "Invoice checker",
        instructions: "Check an invoice.",
        input_schema: {
          type: "object",
          required: ["invoice_id"],
          properties: {
            invoice_id: { type: "string", title: "Invoice ID", description: "Identifier to verify" },
          },
        },
      },
    } as unknown as Agent;

    const workflowAgent = {
      agent_id: "kyb-flow",
      kind: "workflow",
      revision: "rev-1",
      archived_at: null,
      definition: {
        name: "KYB Flow",
        workflow: {
          v: 2,
          name: "kyb",
          input: { schemaId: "in" },
          schemas: {
            in: {
              type: "object",
              required: ["merchant"],
              properties: { merchant: { type: "string", examples: ["Acme Corp"] } },
            },
          },
        },
      },
    } as unknown as Agent;

    const startRun = vi.fn(async () => ({ run: { run_id: "run-typed-1" } as Run, status: 202 }));
    const go = vi.fn();
    const v2 = makeClient({
      listMissions: vi.fn(async () => ({ missions: [], teams_enabled: true })),
      listAgents: vi.fn(async () => ({ agents: [structuredAgent, workflowAgent], next_cursor: null })),
      startRun,
    });

    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<MissionsPage v2={v2} initialProject="atlas" go={go} />));
    await until(() => document.body.textContent?.includes("Start a mission"));

    const singleRadio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((r) => r.value === "single")!;
    await act(async () => singleRadio.click());

    // Structured-input agent renders its typed Invoice ID input and submits without needing Prompt.
    const invoiceInput = await until(() =>
      [...document.querySelectorAll<HTMLInputElement>("label input")].find((el) => el.closest("label")?.textContent?.includes("Invoice ID")),
    );
    await setValue(invoiceInput, "INV-42");
    const submitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start run")) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => submitBtn.click());

    expect(startRun).toHaveBeenCalledWith(
      "invoice-check",
      { input: { invoice_id: "INV-42" }, project_id: "atlas" },
      expect.any(String),
    );
    expect(go).toHaveBeenCalledWith("#/runs/run-typed-1");

    // Switch to the workflow agent: JSON textarea prefilled from schema, Spend cap hidden, JSON object submitted.
    const agentPicker = document.querySelector<HTMLButtonElement>('button[aria-label="Agent"]')!;
    await act(async () => agentPicker.click());
    const wfOption = await until(() => [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("KYB Flow")) as HTMLElement | undefined);
    await act(async () => wfOption.click());

    const jsonBox = await until(() => document.querySelector<HTMLTextAreaElement>("textarea.font-mono"));
    expect(JSON.parse(jsonBox.value)).toEqual({ merchant: "Acme Corp" });
    expect(document.body.textContent).not.toContain("Spend cap (USD)");
    await setValue(jsonBox, '{"merchant":"Northwind"}');
    const wfSubmit = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start run")) as HTMLButtonElement;
    await act(async () => wfSubmit.click());

    expect(startRun).toHaveBeenLastCalledWith(
      "kyb-flow",
      { input: { merchant: "Northwind" }, project_id: "atlas" },
      expect.any(String),
    );
  });
});
