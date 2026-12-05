// The run's own model provider's hosted search, injected (WebConfig.native): web_search only, ended by the call's
// deadline. It is asked a search's first query, and its answer carries the search's objective and queries.
import { defineProvider, type ProviderRun } from "../provider.js";

export const native = defineProvider({ id: "native", label: "the model provider's own search", ops: ["search"] }, ({ native: search }): ProviderRun => ({
  async search({ ask: { objective, queries, n }, deadline }) {
    if (!search) return { answer: { error: "web_search: no native search was given" } };
    const searched = await search(queries[0] ?? objective, n, deadline);
    return "error" in searched.answer ? searched : { ...searched, answer: { ...searched.answer, objective, queries } };
  },
}));
