// The run's own model provider's hosted search, injected (WebConfig.native): web_search only, ended by the call's
// deadline. It is asked a search's first query, and its answer carries the search's objective and queries. A hosted
// search takes no date field, so a search's after goes in its words; the Web's one filter keeps its results to it.
import { defineProvider, type ProviderRun } from "../provider.js";

export const native = defineProvider({ id: "native", label: "the model provider's own search", ops: ["search"] }, ({ native: search }): ProviderRun => ({
  async search({ ask: { objective, queries, n, after }, deadline }) {
    if (!search) return { answer: { error: "web_search: no native search was given" } };
    const query = queries[0] ?? objective;
    const searched = await search(after ? `${query}, published on or after ${after}` : query, n, deadline);
    return "error" in searched.answer ? searched : { ...searched, answer: { ...searched.answer, objective, queries } };
  },
}));
