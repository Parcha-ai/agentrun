# Send run traces to Sentry or any OpenTelemetry backend

AgentRun's server can export a trace of every run over OTLP/HTTP (on a pi or CLI harness, a workflow, a backend SDK run
or a native job): an `invoke_agent` span for the run, a `chat` span per model request with its tokens, and an
`execute_tool` span per tool call. The spans follow the OpenTelemetry GenAI
semantic conventions ([v0.1.0][genai]), so any backend that reads those shows a run's model calls, tool calls, tokens
and cost with no SDK of its own in the run. This page sets it up for Sentry, and for any other backend through an
OpenTelemetry Collector. What the trace holds and the variables it takes are in
[AgentRun Server](../packages/serve/README.md#traces-opentelemetry).

Tracing is off until an OTLP endpoint is set. Set the variables where the server (and any runner) starts. No run ever
receives them: no `OTEL_*` variable reaches a run's harness, tools or computer, so the auth header stays out of the box.

## Sentry

The short way: set `SENTRY_DSN` (and `SENTRY_ENVIRONMENT`) where the server and its runners start. Errors become
issues, and the traces and log lines go to the same project over OTLP, with no other variable
([AgentRun Server](../packages/serve/README.md#sentry-sentry_dsn)). To filter by service, set `OTEL_SERVICE_NAME`
(for example `agentrun-server` and `agentrun-runner` when they run apart). Issues carry it as the `service` tag;
traces and logs carry it as `resource.service.name`. The rest of this section sets the OTLP variables by hand, which
is what to do for traces and logs without the issues.

Sentry takes OTLP traces directly ([Sentry: OTLP traces][sentry-otlp]). In Sentry, open your project's
**Settings → Client Keys (DSN) → OpenTelemetry (OTLP)**. It shows the OTLP endpoint and the auth header. Set two
variables:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT="<your-sentry-otlp-endpoint>"
OTEL_EXPORTER_OTLP_HEADERS="x-sentry-auth=sentry sentry_key=<your-public-key>"
```

`<your-sentry-otlp-endpoint>` is the combined OTLP endpoint, of the form
`https://o<org-id>.ingest.sentry.io/api/<project-id>/integration/otlp`; the exporter adds `/v1/traces`. Sentry's own
page names the traces-only variables instead, and those work as written: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` set to
the traces endpoint (the one ending in `/integration/otlp/v1/traces`, taken as given) and
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` set to the same header. The header value may also be percent-encoded
(`sentry%20sentry_key=...`), as the [OTLP exporter spec][otlp-env] writes header values.

Then open **Explore → Agents** in Sentry ([Sentry: Agents][sentry-agents]):

- **Agents**: every span carries `gen_ai.agent.name`, the agent's name as you gave it, and `gen_ai.agent.id`, its id
  ([GenAI agent spans][genai-agent]), so a run is listed under the agent that ran. The harness that ran it is
  `agentrun.harness`, and who it was started for is `agentrun.caller`: `token:<id>`, `token:<id>/<name>` (the person a
  backend names in the `AgentRun-Caller` header), `key:<id>` or `trigger:<id>`, none for a run with no caller. Filter on
  it to see one caller's runs when a backend starts every person's run on one server token.
- **Traces**: one trace per run. Its root is `invoke_agent {agent name}`; under it, `chat {model}` for each model request
  and `execute_tool {tool}` for each tool call, in order, each with its duration and any error. A run that a runner
  took up again (a resume) has one `invoke_agent` span per claim, all in the same trace. A backend SDK run's and a native
  job's model requests are their own, never seen by the server: a backend SDK run's job is one `chat` span with the
  usage its completion reports, and a native job's turn one `chat` span with the usage its CLI reports for the turn. A
  job or turn that failed is in error with `error.type=error_after`, one cancelled or stopped with `stopped`, with no
  token counts.
  Their calls are the ones they report.
- **LLM Calls**: each `chat` span with its provider, model and tokens: `gen_ai.usage.input_tokens` (the whole input,
  cache included), `gen_ai.usage.cache_read.input_tokens`, the cache write, and `gen_ai.usage.output_tokens`.
- **Cost**: Sentry prices each `chat` span from its tokens and model when its price list knows the model
  ([Sentry: model costs][sentry-costs]); an unknown model costs 0 there. A request billed to a plan, and every turn of a
  plan harness, has `agentrun.billing=plan` and no token counts, so Sentry gives it no cost. The run's `invoke_agent`
  span carries `agentrun.billing=plan` too, so the Agents view can tell a plan run from one with an unknown price.
- **Conversations**: spans grouped by `gen_ai.conversation.id`, which is the run id. Content is off by default: no span
  holds a prompt, a message, or a tool's arguments or result, so a conversation shows its calls and no transcript.
  [Content capture](#content-capture), below, puts a run's messages on its spans.

Two attributes Sentry reads are filled in by Sentry rather than sent:

- `gen_ai.response.model` is set only on a native job's turn and a backend SDK run's job, whose harness says which
  model answered. Elsewhere Sentry uses `gen_ai.request.model` in its place ([Relay][relay-model]).
- The cache write goes under both names: `gen_ai.usage.cache_write.input_tokens` (OpenTelemetry's) and
  `gen_ai.usage.cache_creation.input_tokens` (the one Sentry's cost reads, [Relay][relay-cost]). Sentry prices the
  uncached input as `input_tokens - cache_read - cache_creation` ([Relay][relay-raw]), which is why `input_tokens`
  includes the cache for every provider, Anthropic's too.

Reasoning tokens are not on chat spans yet.

### Logs

The same two variables send the server's and the runner's log lines (every line of their logs; a notice or a fault's
stack the server writes straight to stderr is not one) to Sentry's **Logs** too ([Sentry: OTLP
logs][sentry-otlp-logs]): the exporter adds `/v1/logs` to the combined endpoint. Sentry's page names the logs-only
variables, and those work as written: `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (the one ending in
`/integration/otlp/v1/logs`) and `OTEL_EXPORTER_OTLP_LOGS_HEADERS`. Each line is one log, its fields searchable as
`agentrun.run`, `agentrun.agent`, `agentrun.status` and so on, and a run's lines show in its trace. Set
`OTEL_LOGS_EXPORTER=none` to send traces alone. What a record holds is in
[AgentRun Server](../packages/serve/README.md#logs-over-otlp).

To keep the logs in Sentry and send them to a collector of your own as well (Grafana Loki through an OpenTelemetry
Collector, say), set `AGENTRUN_OTLP_LOGS_ENDPOINT` to that collector (`http://collector.example:4318`). Every record
goes to both; the collector gets no header and no key, and the traces stay as they are. Setting
`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` instead would move the logs: an OTLP endpoint of your own replaces the one the DSN
names, for traces too. See [AgentRun Server](../packages/serve/README.md#logs-over-otlp).

### The server's requests

The server traces each API request it answers too, one span per request named by its route's template
(`GET /v2/runs/{run_id}`), the MCP endpoint and a share host's API included, so a server with no runner beside it still
sends traces. Sentry reads them as `http.server` transactions of the server's service. Health and liveness probes make
none. What a span holds is in
[AgentRun Server](../packages/serve/README.md#the-servers-requests).

The service is `resource.service.name` in Sentry (`agentrun` unless `OTEL_SERVICE_NAME` says otherwise), and the
environment is `deployment.environment.name` from `OTEL_RESOURCE_ATTRIBUTES`: set it to the environment your other
projects' alerts read (`OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production`).

## Content capture

Content capture is opt-in and off by default. Set one variable where the server (and any runner) starts:

```sh
OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true
```

or the pinned conventions' own, `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY`, which decides whenever it is
set (`NO_CONTENT` or `EVENT_ONLY` keep content off). A run never receives either. It covers a run on a pi or CLI
harness (on pi, the model's text is each turn's answer); a workflow's run, a backend SDK run and a native job carry
no content yet. The run's `invoke_agent` span then
carries its system prompt (`gen_ai.system_instructions`), the messages its model was given (`gen_ai.input.messages`)
and the model's text (`gen_ai.output.messages`), and each `execute_tool` span the call's arguments
(`gen_ai.tool.call.arguments`) and, for a call that succeeded, its result (`gen_ai.tool.call.result`). Every string goes
through the run's redactor first, then each attribute whole (a secret split across strings is cut too), and each
attribute is at most 16,384 bytes. Details are in
[AgentRun Server](../packages/serve/README.md#content-capture-opt-in).

Sentry reads these five attributes under these names ([Sentry's conventions][sentry-conventions]). Before you turn it
on, know where the content goes. It is stored in Sentry with the trace, for as long as Sentry keeps your traces, and
anyone in your Sentry organization who can open the project can read every prompt, answer and tool result in it: every
member while the organization's Open Membership is on (Sentry's default: any member can join any team), else the
members of the teams that own the project, and always the organization's owners and managers
([Sentry: membership][sentry-membership]). The runner's redactor cuts
the secrets the run holds, and the text a tool call types into a page (a fill, type, press or select action's value, or
a script that types or sets a value) is kept only as its length; anything else your runs read or write (a customer's document, a file a tool opened, a value
the model wrote) is sent as it is. Leave it off unless your Sentry project may hold that data.

## Any other backend, through a Collector

Point the server at an [OpenTelemetry Collector][collector] and let the Collector forward to your backend. A minimal
Collector config, with an OTLP receiver and an `otlphttp` exporter:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

exporters:
  otlphttp:
    endpoint: <your-backend-otlp-endpoint>
    headers:
      <your-auth-header>: <your-auth-value>

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp]
```

Then set `OTEL_EXPORTER_OTLP_ENDPOINT="http://<collector-host>:4318"` where the server starts. The `otlphttp` exporter
adds `/v1/traces` to `endpoint`; for a backend that gives a full traces URL, set `traces_endpoint` to it instead
([otlphttp exporter][otlphttp]). A Collector also forwards to Sentry: use its OTLP endpoint and the `x-sentry-auth`
header there ([Sentry: Collector][sentry-collector]).

## How spans leave

Spans are sent in the background, so a run's end never waits on the collector or backend. A server or runner that stops
waits at most 3 s to send what is left. A runner with tracing on says so in its log as it starts, with the endpoint's
origin alone: scheme, host and port, never its user, password, path, query, fragment or headers. A backend that is
down costs the dropped spans and a log line with that origin and the time, then at most one line a minute counting the
failed exports since the last; the run is not affected. A run is sampled whole or not at all (`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`), so a trace is never
missing part of its run. `OTEL_SDK_DISABLED=true` turns tracing off even with an endpoint set.

An endpoint with a user, a password, a query or a fragment is refused, since the headers (the backend's key) go to it:
tracing is off for it, nothing is sent, and the runner says why once as it starts, naming the variable and the
endpoint's origin alone (`[otel] tracing is off: OTEL_EXPORTER_OTLP_ENDPOINT takes no query or fragment:
https://collector.example:4318`). The server and its runs carry on. Put the credential in `OTEL_EXPORTER_OTLP_HEADERS`.

[genai]: https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0
[sentry-membership]: https://docs.sentry.io/organization/membership/
[sentry-conventions]: https://github.com/getsentry/sentry-conventions/tree/main/model/attributes/gen_ai
[genai-agent]: https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-agent-spans.md#L213-L272
[otlp-env]: https://github.com/open-telemetry/opentelemetry-specification/blob/v1.62.0/specification/protocol/exporter.md
[sentry-otlp]: https://github.com/getsentry/sentry-docs/blob/fba2d1a3c4cf875cf51395a981e0e561880f1e8f/docs/concepts/otlp/direct/traces.mdx
[sentry-otlp-logs]: https://github.com/getsentry/sentry-docs/blob/fba2d1a3c4cf875cf51395a981e0e561880f1e8f/docs/concepts/otlp/direct/logs.mdx
[sentry-agents]: https://github.com/getsentry/sentry-docs/blob/fba2d1a3c4cf875cf51395a981e0e561880f1e8f/docs/product/agents/index.mdx
[sentry-costs]: https://github.com/getsentry/sentry-docs/blob/fba2d1a3c4cf875cf51395a981e0e561880f1e8f/docs/product/agents/costs.mdx
[sentry-collector]: https://github.com/getsentry/sentry-docs/blob/fba2d1a3c4cf875cf51395a981e0e561880f1e8f/docs/concepts/otlp/forwarding/pipelines/collector.mdx
[relay-model]: https://github.com/getsentry/relay/blob/b95381eca6c2d794bf9b13afce6f48bd02c2cfe3/relay-event-normalization/src/eap/ai.rs#L59-L71
[relay-cost]: https://github.com/getsentry/relay/blob/b95381eca6c2d794bf9b13afce6f48bd02c2cfe3/relay-event-normalization/src/eap/ai.rs#L193-L199
[relay-raw]: https://github.com/getsentry/relay/blob/b95381eca6c2d794bf9b13afce6f48bd02c2cfe3/relay-event-normalization/src/normalize/span/ai.rs#L57-L64
[collector]: https://opentelemetry.io/docs/collector/
[otlphttp]: https://github.com/open-telemetry/opentelemetry-collector/blob/d56d0a1c98b680549fed9c595c731cb26a473f3b/exporter/otlphttpexporter/README.md
