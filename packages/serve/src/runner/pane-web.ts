// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane's web_fetch (pane-mcp.ts), the run's own web_fetch on the
// server: the page read through the run's Web (web-fetch.ts fetchFor: its public-host guard, the providers the env's
// plane picks, a receipt on the server's log), shown to the model as a headless run's web_fetch shows it (webFetchText).
// Loaded at a pane's first page, so a pane that reads none loads no web code.
import { webFetchText } from "@parcha/agentrun-web";
import { FAUX_ENV } from "../model.js";
import { fetchFor, WEB_FETCH_TOOL } from "../web-fetch.js";
import { fetchOptions } from "../web-run.js";

export async function paneFetch(env: NodeJS.ProcessEnv, args: { url?: unknown; offset?: unknown; max_chars?: unknown; objective?: unknown }, signal: AbortSignal): Promise<{ ok: boolean; text: string }> {
  const page = await fetchFor(env, args.url, {
    ...(await fetchOptions(env, FAUX_ENV)),
    ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
    ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
    ...(typeof args.objective === "string" ? { objective: args.objective } : {}),
    signal,
  });
  return { ok: (page as { ok?: boolean }).ok !== false, text: webFetchText(page, WEB_FETCH_TOOL) };
}
