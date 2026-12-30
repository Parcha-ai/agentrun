// An agent's version as a run's move to it reads it (src/run-revision-move.ts), with no provider and no store.
export const OFFERS = ["location", "contact", "free_times", "calendar_entry", "confirm", "live_location"];
export const box = { kind: "sandbox", provider: "modal" };
/** An agent of `definition`, and what its starts read of a server that offers all of it. */
export function agentOf(definition, id = "r") {
  const revision = { id, agentId: "a", kind: "agentic", body: { instructions: "Ask.", harness: "pi", tools: ["ask_person"], skills: {}, ...definition } };
  const deps = {
    deviceAnswers: OFFERS, runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => undefined, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }), serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => undefined,
    existingMachine: async (named) => ({ ...named, region: null }),
  };
  return { revision, deps, entry: { agent: { id: "a", name: "Guide", currentRevision: id }, revision, version: 1 } };
}
