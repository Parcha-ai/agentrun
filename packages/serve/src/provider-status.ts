/** A provider's HTTP status as each harness puts it, at the start of the run's error (a 401 shown here):
 *  - pi-ai: `401: <body>` (its OpenAI-shaped APIs, OpenRouter's chat completions among them), `401 <body>` (Anthropic's
 *    SDK), or `<provider> API error (401): <body>` (its Responses API, serve's gateway's `agent-model API error (401): …`);
 *  - the Claude CLI, named by its adapter: `claude-agent: Failed to authenticate. API Error: 401 <message>`;
 *  - the Codex binary, named by its adapter: `codex: unexpected status 401 Unauthorized: <message>, url: …`;
 *  - the model proxy's own words for a provider's refusal of the request's model (the kernel's modelRefusedWords), which
 *    a CLI harness's turn ends on, named by its adapter: `claude-agent: the model provider does not serve <model> (HTTP
 *    404): name a model it serves`. These are AgentRun's words, never the provider's, so its status is read from them.
 *  The match ends at the status, and the provider's words follow it. */
const STATUS = /^(?:(\d{3})\b|[^:\n]*\berror \((\d{3})\)|(?:claude-agent: )?(?:Failed to authenticate\. )?API Error: (\d{3})\b|(?:codex: )?unexpected status (\d{3})\b|(?:[a-z][\w-]*: )?the model provider does not serve [^\n]+? \(HTTP (\d{3})\))/;

/** The failure status (4xx, 5xx) a model request failed with (its provider's, or a gateway's in front of it), read from its harness's envelope at the start of `text`, a run's
 *  error (STATUS), never from the provider's words; undefined when there is none. With its match's length. */
export function statusAt(text: string): { status: number; end: number } | undefined {
  const at = STATUS.exec(text);
  const status = Number(at?.slice(1).find(Boolean));
  return at && status >= 400 && status <= 599 ? { status, end: at[0].length } : undefined;
}

/** The failure status a model request failed with, as `text`, a run's error, starts with it (statusAt); undefined when none. */
export const providerStatus = (text: string | undefined): number | undefined => (text ? statusAt(text)?.status : undefined);
