// One request's lifecycle. The caller performs socket and booking effects at their existing call sites.
type Reply = { readonly ok: boolean; readonly status: number };
type Read = {
  readonly sentAt?: number;
  readonly reply?: Reply;
  readonly firstError?: "before-abort" | "after-abort";
};
type Result =
  | { readonly kind: "never-sent" }
  | { readonly kind: "eof" | "interrupted"; readonly read: Read; readonly stoppedByClient: boolean; readonly failedCode?: string };
type Phase =
  | { readonly kind: "admitted" }
  | { readonly kind: "reading"; readonly read: Read }
  | { readonly kind: "settling" | "settled"; readonly result: Result };

type Finish = {
  readonly phase: Phase;
  readonly delivery: { readonly kind: "attached" } | { readonly kind: "left"; readonly at: number };
  readonly filter: { readonly kind: "none" | "noticed" } | { readonly kind: "draining"; readonly resolve: () => void };
  readonly cut: boolean;
};

export type FinishEvent =
  | { readonly kind: "send"; readonly at: number }
  | { readonly kind: "headers"; readonly reply: Reply }
  | { readonly kind: "client-close"; readonly at: () => number }
  | { readonly kind: "filter" }
  | { readonly kind: "filter-drain"; readonly resolve: () => void }
  | { readonly kind: "cut" }
  | { readonly kind: "stream-error"; readonly aborted: boolean }
  | { readonly kind: "finish-read"; readonly end: "eof" | "interrupted"; readonly aborted: boolean; readonly failedCode?: string }
  | { readonly kind: "never-sent" }
  | { readonly kind: "settled" };

export const initialFinish: Finish = { phase: { kind: "admitted" }, delivery: { kind: "attached" }, filter: { kind: "none" }, cut: false };

export function moveFinish(state: Finish, event: FinishEvent): Finish | undefined {
  const { phase } = state;
  const readingOrFinishing = phase.kind === "reading" || (phase.kind === "settling" && phase.result.kind !== "never-sent");
  switch (event.kind) {
    case "send":
      // Sent again before any answer was taken: it is timed from its last send.
      if (phase.kind === "admitted" || (phase.kind === "reading" && !phase.read.reply)) return { ...state, phase: { kind: "reading", read: { sentAt: event.at } } };
      return;
    case "headers":
      if (phase.kind === "reading" && !phase.read.reply) return { ...state, phase: { kind: "reading", read: { ...phase.read, reply: event.reply } } };
      return;
    // A socket close after EOF leaves its delivery result alone.
    case "client-close":
      if (state.delivery.kind === "left" || ((phase.kind === "settling" || phase.kind === "settled") && phase.result.kind === "eof")) return;
      return { ...state, delivery: { kind: "left", at: event.at() } };
    case "filter":
      if (readingOrFinishing && state.filter.kind === "none") return { ...state, filter: { kind: "noticed" } };
      return;
    case "filter-drain":
      if (readingOrFinishing && state.filter.kind === "noticed") return { ...state, filter: { kind: "draining", resolve: event.resolve } };
      return;
    case "cut":
      if (readingOrFinishing && !state.cut) return { ...state, cut: true };
      return;
    case "stream-error":
      if (phase.kind !== "reading" || phase.read.firstError !== undefined) return;
      return { ...state, phase: { kind: "reading", read: { ...phase.read, firstError: event.aborted ? "after-abort" : "before-abort" } } };
    case "finish-read": {
      if (phase.kind === "settling" || phase.kind === "settled") return;
      const read = phase.kind === "reading" ? phase.read : {};
      if (event.end === "eof" && !read.reply) return;
      // An aborted upstream may end cleanly. An error observed before the abort still belongs to the provider.
      const stoppedByClient = state.delivery.kind === "left" && read.reply?.ok !== false && event.aborted && read.firstError !== "before-abort";
      const result: Result = { kind: event.end, read, stoppedByClient, ...(event.failedCode === undefined ? {} : { failedCode: event.failedCode }) };
      return { ...state, phase: { kind: "settling", result } };
    }
    case "never-sent":
      if (phase.kind === "admitted") return { ...state, phase: { kind: "settling", result: { kind: "never-sent" } } };
      return;
    case "settled":
      if (phase.kind === "settling") return { ...state, phase: { kind: "settled", result: phase.result } };
      return;
  }
}
