// A custody port over one driver, and a call on an actions-only browser, for a test that runs the page tools with no harness.
export function portOf(driver) {
  const session = { driver, tag: "ar-run-1-1", sessionId: "sess-1", record: { lastUrl: "https://example.test/form" }, notice: null, interrupted: null, recorded: false, effects: null, downloads: null };
  return { session: async () => session, dispatching: async () => {}, journal: async () => {}, mark: async () => {}, settle: async () => {}, ended: async () => false, dropped: async () => {}, navigated: async () => {} };
}
export const callOf = (own = {}) => ({ callId: "c1", conversationId: 1, signal: undefined, label: "node", redact: (value) => value, evidence: { file: async () => ({ path: "evidence/x.md" }) }, actionsOnly: true, ...own });
