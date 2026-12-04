// Typechecked with the serve package (tsconfig.test.json), never run: a provider's search takes one SearchCall.
// Each @ts-expect-error line must fail to typecheck; one that passes fails the check.
import type { ProviderRun, SearchCall } from "@parcha/agentrun-web/server";

declare const run: Required<ProviderRun>;
const ask = { objective: "widgets", queries: ["widgets"], n: 3 };
const deadline = AbortSignal.timeout(60_000);

export const call: SearchCall = { ask, deadline, signal: new AbortController().signal, bounds: { searchMs: 1 }, client: { session: "s" } };
export const searched = run.search({ ask, deadline });
export const custom: ProviderRun = { search: async ({ ask: { objective } }) => ({ answer: { error: objective } }) };

// @ts-expect-error the positional form of before
export const positional = run.search(ask, deadline);
// @ts-expect-error a call names its deadline
export const noDeadline: SearchCall = { ask };
