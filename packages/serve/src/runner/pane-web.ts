// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane's web tools (pane-mcp.ts), the run's own on the server, shown to
// the model as a headless run's are shown:
//   - web_search: the run's web_search (web-search.ts searchFor: the search providers the env's plane picks, a receipt on
//     the server's log), its answer as searchText words it;
//   - web_fetch: the page read through the run's Web (web-fetch.ts fetchFor: its public-host guard, its providers, a
//     receipt on the server's log), as webFetchText words it.
// Loaded at a pane's first search or page, so a pane that reaches no web loads no web code.
import { searchText, webFetchText } from "@parcha/agentrun-web";
import { FAUX_ENV } from "../model.js";
import { fetchAskOf, fetchFor, WEB_FETCH_TOOL } from "../web-fetch.js";
import { fetchOptions } from "../web-run.js";
import { searchFor } from "../web-search.js";

export async function paneSearch(env: NodeJS.ProcessEnv, args: Record<string, unknown>, signal: AbortSignal, redactGuard?: (text: string) => string): Promise<{ ok: boolean; text: string }> {
  const answer = await searchFor(env, args, signal, undefined, redactGuard);
  return { ok: !("error" in answer), text: searchText(answer) };
}

export async function paneFetch(env: NodeJS.ProcessEnv, args: { url?: unknown; offset?: unknown; max_chars?: unknown; objective?: unknown }, signal: AbortSignal, redactGuard: (text: string) => string): Promise<{ ok: boolean; text: string }> {
  // The part asked for, as a headless run's web_fetch asks it (fetchAskOf: `part`, or with an objective `find` and its
  // `fallback`); the Web refuses an offset or max_chars given beside it.
  const page = await fetchFor(env, args.url, {
    ...(await fetchOptions(env, FAUX_ENV)),
    ...fetchAskOf({
      ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
      ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
      objective: args.objective,
    }),
    signal, redactGuard,
  });
  return { ok: (page as { ok?: boolean }).ok !== false, text: webFetchText(page, WEB_FETCH_TOOL) };
}
