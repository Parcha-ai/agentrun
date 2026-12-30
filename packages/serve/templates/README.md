# Template packages

A template package is one folder that makes a working agent: its manifest, its instructions, its skills, its rules and
its evals. The server ships the packages in this folder, checks each one whole at its start (a broken one stops the
start), lists them at `GET /v2/templates`, reads one whole (its instructions and every skill file) at
`GET /v2/templates/{name}` and applies one with `POST /v2/templates/{name}/apply`. Nothing in a package
runs at apply: it is read, checked, and made into the same agent and trigger records `POST /v2/agents` and
`POST /v2/triggers` make. `agentrun template validate DIR` runs the server's own check on a folder.

A package's agent is agentic (agent.md's body is its instructions) or a workflow: a [workflow package](#workflow-packages)
names a JSON file holding an agentrun-dsl workflow, and apply makes a workflow revision of it.

[Giving a template tools](TOOLS.md) is the short guide to declaring, pinning and approving a template's tools.

```
code-review/
  agent.md                 front matter = the whole manifest; body = the agent's instructions
  skills/<name>/SKILL.md   Agent Skills: front matter names the skill (= its folder) and describes it
  rules/*.md               rules each skill reads: apply puts a copy beside each SKILL.md
  evals/<case>/prompt.md   a case's run input (front matter: description, runs, max_cost_usd, ...)
  evals/<case>/graders/*.md   front matter `type`: llm, regex, tool_used, file_exists, mailbox or handed
  evals/<case>/case.yaml, evals/<case>/fixtures/   optional
  skills/review/findings.schema.json   any other file the manifest names (here the answer's schema, which the
                           skill beside it names)
```

```
stream-router/
  agent.md                 front matter = the whole manifest; no body (a workflow package)
  router.workflow.json     the agent's workflow, which the manifest's `workflow` names
  samples/<file>           optional: files a person runs the agent on, each named by a sample in `samples`
```

Links and other special files are refused anywhere in the folder, and its only folders are `skills/`, `rules/`,
`evals/` (a workflow package has none of these three) and `samples/` ([Samples](#samples)). The server checks evals for their layout only and runs none; `agentrun template eval DIR` runs them
([Running the evals](#running-the-evals)).

## The packages this server ships

None needs a sandbox (code-review and agent-scout prefer a shell and run without one): each reads and writes through web tools and MCP
servers the owner saves.

**Writes are bounded.** Every package reads content someone else wrote (web pages, pull requests, form submissions),
so no package puts a write in its own `allow`. A tool the owner ticks at apply is granted, not allowed: apply writes
no permission for it, so it follows this server's tool settings: under `approvals: ask` a ticked write asks the owner
first unless the owner allowed it in Settings → Tools, and a ticked read runs unasked only where the owner turned on
Allow reads for its server. A package whose job runs on triggers (code-review, inbound-lead,
market-monitor, release-notes, stream-router) runs unattended (`approvals: never`), so the writes the owner ticks at apply don't ask (a
write left unticked is not granted at all): each is held by its pin,
which the tool gate checks before it allows or asks anything (a review can only COMMENT, a send only reaches the channel
set at apply, a draft issue is only ever created), or, where no pin can bound it, by a stated rule (a test lists both).
Apply writes each pin into the agent's own tool settings, so a pinned write never runs without its pin. The unpinned
writes a package offers for the owner's grant (inbound-lead's HubSpot note, whose destination is a contact that differs
each run) are the rule-bounded ones above, and once granted they run unasked under `never`. No package offers a write
whose object argument a pin can't bound: inbound-lead puts the fit score in its note's text, not in a contact update
that could overwrite any field. A package that holds `web_fetch` reads nothing through MCP: text it reads could have it
put private data in a URL it fetches, so inbound-lead takes its contact from the CRM event's own payload and never reads
the CRM.

**Every scoped tool is pinned, reads too.** A package that reads text anyone can write pins every MCP tool that takes a
scope argument (a GitHub `owner` and `repo`, a channel) to its parameters, reads as well as writes, so a hostile pull
request, release or page can't have a read reach another repository the credential reaches and a write quote it where
its author reads it. A free-text search across everything the credential sees (GitHub's `search_code`,
`search_issues`, `search_pull_requests`) can't be pinned, so no package uses one: they list and read instead. A
repository is two parameters, `owner` and `repo`, because GitHub's tools take them apart. `code-review` and
`release-notes` pin each of their GitHub tools to them, and each has an eval case (`other-repo`) where the untrusted text
asks for another repository's file.

**A pinned send goes only where the owner set.** A package may pin a send's destination to a parameter (`pin` in its
`mcp` entry): apply writes it into the agent's tool settings, and the server's tool gate refuses any call of that tool
whose destination is not the pinned one, before it is sent or asked about, even once the owner granted the tool. So
a page that talks the agent into posting elsewhere gets a refusal, never a post. A pin fixes where a send goes, not
what it says. A write to a record (a CRM contact) can be fenced to the fields it may set with a keys pin
(`properties: {keys: ["${parameters.crm_score_property}"]}`): a call that sets any other field is refused; which record
it writes is held by its skill's own check, or by a pin of the record's id. A pinned tool takes only the arguments
its listing declares, so an alias the server takes for a pinned argument that the listing does not declare (Gmail's
`to` beside `recipient_email`) is refused without a pin of its own.
`market-monitor` pins `SLACK_SEND_MESSAGE`'s `channel` and `GMAIL_SEND_EMAIL`'s `recipient_email` to its `channel`
parameter (and keeps `cc`, `bcc`, `extra_recipients` and `from_email` out), and `inbound-lead` pins
`SLACK_SEND_MESSAGE`'s `channel` to its `slack_channel` (both Composio actions). Neither pins the name the action
also takes the destination by (Slack's `channel_id`, Gmail's `to`): neither listing declares it, so the gate refuses
it. `market-monitor`'s `channel` takes a Slack channel id or an email address: each
pin applies only to its own tool, so a channel id leaves no address `GMAIL_SEND_EMAIL` can send to and an address no
channel Slack can post in, and its skill sends with the tool that matches the destination's kind. A send whose
destination parameter apply was not given is set to deny, so it never runs, with a `pins.<tool>` warning that names
the parameter to give.

**Scope the credentials.** An allowed read reaches whatever the saved credential reaches, less what a pin holds it from.
Install the GitHub App only on the repositories its agents work on, connect the HubSpot toolkit with the scopes its
tools need, and so on: once
the owner grants a write, text the agent read could try to copy what that read reaches into it.

| Package | What it does | Started by | Needs |
|---|---|---|---|
| `agent-scout` | Reads a repository on a read-only checkout of its default branch (`checkout: repository`, in `repo/`) and answers at most five places its app needs an AI agent, each with the lines that show it, the typed input the app already has there, the typed answer it would use and where it would call it. The server reads its answer into the console's Suggested agents page, where a person creates (a pull request adds the agent and a client) or discards each ([Suggested agents](../README.md#suggested-agents)). It writes nothing | a scan from the Suggested agents page (`POST /v2/suggestions/scans`), or a run naming `https://github.com/<owner>/<repo>` | a shell where there is one (read-only bash, as code-review's), else `read` alone over the checkout's file list; the GitHub App for a private repository |
| `document-review-batch` | A [workflow package](#workflow-packages) of decisions, no agent loop: up to 20 attached business documents (certificates of incorporation, IRS EIN notices, bank letters), four at a time. For each, `pdf_pages` draws page 1, Jev says what kind of document it is and answers five typed checks (altered, the issuer's marks, every signature line signed, one company name throughout, no date after `as_of`), a code node applies pass and fail lines, and an unsure page gets a second look that holds it for review below 0.75 confidence; a document that will not render is listed unreadable and the batch goes on, and one whose decision Jev refuses goes to review. Two reports follow side by side, a table built by code and a write-up from one `llm` call | a run whose input names the attached documents (`documents: ["inputs/<file>", ...]`, at most 20, a run's file limit, and `as_of`) | `TYPESAFE_API_KEY` (its `secrets`: apply refuses without it), since Jev's questions carry the page image; the write-up runs on this server's model |
| `code-review` | Reviews a pull request for real bugs, with Sonnet 5.6 on Claude Code unless you pick another of its models. It posts one comment review with P0/P1/P2 findings, never an approval (its write is pinned to COMMENT). A re-review looks at the push and says of each open finding whether it is fixed. AgentRun checks the pull request out first (`checkout: pull_request`, in `repo/`), and the reviewer's shell stays read-only. It reads the repository's `CODEREVIEW.md` at the base. Each run is capped at $5 | a run naming a PR, or its GitHub trigger on each pull request opened, reopened, updated or marked ready | a shell (`computer: [shell, none]`: with none, it is made without bash and reads through the GitHub tools); a saved GitHub MCP server (source `github`, on the GitHub App) to read the PR and post, every call pinned to its `owner` and `repo`; with neither, a diff in the message |
| `gambling-jury` | A [workflow package](#workflow-packages) of decisions, no agent loop: four decision models at once (Jev and three OpenRouter decision models) say how likely a card payment is for gambling, from its descriptor, memo, amount and the merchant's own site text. Code takes the mean and the spread; when the jurors agree (spread within `max_spread`, mean at or above `yes_at` or below `no_below`) the answer is automatic, otherwise a person decides and sees all four votes (an escalation). The workflow's examples are invented payments: tile, a social casino with sweepstakes coins, event contracts and daily fantasy sports | a run whose input names the case and the payment (`case_id`, `payment`); the band's parameters, each optional, are set at apply: `max_spread` (0.35), `yes_at` (0.7), `no_below` (0.3) | `OPENROUTER_API_KEY` (its `secrets`: apply refuses without it) for the three OpenRouter jurors; Jev: `TYPESAFE_API_KEY`, else that same OpenRouter key |
| `code-review-composio` | A code review where GitHub comes through Composio alone (a hosted server: no GitHub App, no checkout, no shell). Eight reviewers (five quick, three deep), with its own rules, guides and findings schema, read each file's patch and the repository's files through Composio's GitHub tools. The agent posts one COMMENT review in one call, a comment on each finding's line, never an approval (its write is pinned to COMMENT) | a Composio trigger on each new pull request (`GITHUB_PULL_REQUEST_CREATED`), or a run naming a PR | no computer; a saved Composio GitHub server (`required`), every call pinned to its `owner` and `repo` |
| `kyb` | Business due diligence: identity, owners, sanctions against the lists themselves, adverse media, a verdict, every claim cited | a run with the company as typed input (`company`, and optionally `website`, `country`, `registration_number`, `reason`) | nothing; web tools only |
| `kyb-documents` | A [workflow package](#workflow-packages) of decisions, no agent loop: Parallel asks the web whether the company is registered and in good standing in the state it names, with citations, while Jev looks at the three page images (certificate of incorporation, IRS EIN notice, bank letter) for alteration, the seal and the signatures; Jev then cross-checks the pages against the registry answer (same entity, same state, dates in order). Code rejects a forged-looking document or a company no registry knows, sends a mismatch between documents or a registry answer it is unsure of (under 0.7) to a person (an escalation), and approves when everything lines up. Jev reads page 1 of each document. The workflow's examples are a consistent packet and one whose bank letter names another entity | a run whose input names the company, its state and the three attached documents in order (`documents: ["inputs/<file>", ...]`, and `as_of`) | `TYPESAFE_API_KEY` (its `secrets`: apply refuses without it), since Jev's questions carry the page images; Parallel: `PARALLEL_API_KEY`, or `OPENROUTER_API_KEY` |
| `market-monitor` | A weekly digest of what changed at the companies you watch, posted to one Slack channel or address | a weekly schedule (its `cron` and `timezone` parameters, Monday 08:00 UTC by default), or a run | optional: a saved Composio Slack or Gmail MCP server (toolkit `slack` or `gmail`), to send |
| `inbound-lead` | Researches a form or CRM lead, scores it against your ICP, adds a note with the score to the lead's HubSpot contact or posts to Slack | a webhook (needs the seal key): your form tool or relay signs Standard Webhooks bodies of type `lead.submitted`, each lead its own run (3 at once); or a run | optional: a saved Composio HubSpot or Slack MCP server (toolkit `hubspot` or `slack`) |
| `merchant-risk` | A [workflow package](#workflow-packages) of decisions, no agent loop: `web_fetch` reads the merchant's home page; Jev picks the merchant category code that fits what it sells (one of 24, or none) and says whether the page offers prohibited goods (replicas, drugs) or restricted ones (CBD, vapes), and Parallel then checks public sources with that code in hand. Code sets the tier, and the route approves low risk, sends medium risk to a person for enhanced due diligence (an escalation) and declines high risk; a page that can't be read goes to a person. The page goes through the `web_fetch` engine set in Settings, Tools: under `auto` the URL is sent to Firecrawl or Parallel's extract (billed) where the server holds that key, else to keyless Firecrawl, and `kernel` fetches it from this server. The workflow's examples are invented merchants whose pages exist nowhere | a run whose input names the merchant and its home page (`merchant_name`, `url`) | Jev: `TYPESAFE_API_KEY` or `OPENROUTER_API_KEY`; Parallel: `PARALLEL_API_KEY` or `OPENROUTER_API_KEY` |
| `release-notes` | Turns the merged PRs since the last release into user-facing notes, as a draft issue to edit (no MCP tool makes a draft release) | a run naming the release or tag | a saved GitHub MCP server (source `github`, on the GitHub App), every call pinned to its `owner` and `repo`; with none, a list of PRs in the message |
| `stream-router` | A [workflow package](#workflow-packages): one Jev route on each note said into a Sandbar Stream ring picks who acts on it. A note that speaks to your assistant by name (the `assistant` parameter, Arun by default), whatever it asks, goes to your assistant, which prepares the answer, follow-up or draft; one that speaks to the Researcher by name, or asks for research, to a researcher with web search, answering with a short brief and its sources; one that speaks to the Coder by name, or asks for coding work, to a coder that names the repository, the change and the first step; anything else (a grocery item, a passing thought, a quick question Stream answers itself) is none, and no agent wakes. A route Jev is unsure of (below 0.5) is none. Every step reads and prepares only, and each run's result holds the route and the step's reply | a webhook with `signature: stream` (needs the seal key), made with no secret: give it Stream's own (`swh_...`) on the trigger's page (Set secret), then paste its hook URL into Stream's Developer (Webhook) settings with Send interactions and Sign requests on. Each note is its own run, 5 at once | Jev: `TYPESAFE_API_KEY`, or `OPENROUTER_API_KEY` (a run without either is refused); web search for the researcher; a public https address, since Stream posts only to https |
| `certificate-check` | A [workflow package](#workflow-packages) of decisions, no agent loop: `pdf_pages` draws page 1 of one certificate of incorporation, Jev answers six typed questions about the page image (a certificate, altered, sealed, signed, one company name throughout, no date after `as_of`), and a code node holds each probability to its own pass and fail line. All clear is valid, any clear failure is invalid with its reasons, and an unsure page gets a second look from Jev, which sends it to a person (an escalation) below 0.75 confidence. The workflow's examples are a clean page, a retyped filing date and an unclear seal | a run whose input names the attached certificate (`documents: ["inputs/<file>"]`, and `as_of`, the review date) | `TYPESAFE_API_KEY` (its `secrets`: apply refuses without it), since Jev's questions carry the page image and only TypeSafe's own API takes images |

## Workflow packages

A package whose manifest names `workflow: <file>.json` makes a workflow agent: the file holds an agentrun-dsl workflow
(the [DSL's own reference](../../dsl/skills/author/references/language.md)), and apply makes a workflow revision of it
(`definition.workflow`), each `${parameters.<name>}` in its text filled as text, as the body's are. `stream-router` is
one: its assistant's name is a parameter, filled into the route's criteria and the assistant step's label and
instructions.

- A workflow revision keeps no instructions, model, tools, input or output schema of its own: each node carries its
  own, and a run binds the tools its nodes name. So a workflow package has no body, no `skills/`, `rules/` or `evals/`,
  and none of `harness`, `model`, `effort`, `tools`, `tool_policy`, `computer`, `needs`, `checkout`, `inputs`,
  `output` or `learning`: each is refused in words. Its manifest keeps the rest (`mcp`, `parameters`, `secrets`,
  `budget`, `approvals`, `triggers`, and what it is).
- A step uses an app's tool by the package's name for it, `mcp:<toolkit>/<tool>`, and `mcp` lists each one: a tool a
  step names and `mcp` does not list is refused, and so is one listed that no step names, unless a trigger listens to its toolkit. Apply writes each on the
  saved server it maps the toolkit to. Every toolkit is required, and `file` is refused: the next step reads the whole
  answer. No step waits for a person, so apply writes a tool the owner grants as allowed (`tool_settings`), and one left
  ungranted as denied: the agent's runs are refused, naming it, until the owner allows it.
- The workflow is checked as a save checks one (the DSL's checks and the durable runner's refusal), compiled with a
  sample of each parameter, at the server's start, at an import or upload and by `agentrun template validate`, each
  problem at its path in the file (`router.workflow.json/root/steps/0: ...`). It is checked again with other samples,
  and a problem only one set of samples makes (two parameters with no default naming two nodes, whose samples are one
  label) is the apply's, which checks the workflow with the values given. Each trigger's input is checked against
  the workflow's own input in the forms a firing gives the run (its content followed by a pushed source's payload and
  the line saying what fired it, and a firing by hand's, with no payload, which the trigger's create checks), as a
  run's is before its first node, here and again at apply with the parameters given, before anything is made.
- Apply makes the agent with no model: its model nodes run on this server's model for their tiers, so it takes no
  `overrides.model` (`422`). Its budget is the agent's `max_cost_usd`, and its approvals as any package's.
- `GET /v2/templates` shows the file as `workflow` (null for an agentic package); a read answers the workflow whole as
  `workflow`, its `instructions` empty, so the console's install page shows it where an agentic package's
  instructions go.
- An export (`GET /v2/agents/{id}/package`) writes an agentic package only: a workflow agent's is `409
  not_exportable`.

## Samples

A package may ship files to run its agent on, agentic or workflow alike: each sits in `samples/` itself (no folders
there) and is named by a sample in the manifest's `samples`, a list of 1 to 20:

```yaml
samples:
  - name: two-notes                  # lowercase letters, digits and dashes, each sample's own
    title: Two short notes           # 1 to 200 characters
    files: [samples/a.txt, samples/b.txt]   # 1 to 20, a run's most; each attached lands at inputs/<file>
    input: { documents: [inputs/a.txt, inputs/b.txt] }   # the run's input, as written
```

A sample's `input` is checked against the package's input (a workflow package's: its workflow's, as a run's input is
before its first node), and each file it names must be in `samples/`; a file there that no sample names is refused, so
nothing is inferred from an input's text. No sample file is named `message.md`: `inputs/message.md` is a run's opening
message. The files are the package's, never the agent's: outside POST /v2/agents'
limits, as `evals/` is, each at most 8 MiB and all of them at most 32 MiB (an import keeps at most 8 MiB of a package's
files in all). `GET /v2/templates` lists each sample with its files' sizes, and `GET /v2/templates/{template}/samples/{file}`
serves a file's bytes (a download, under the request's own workspace); a run on one uploads each file and names them
in `file_ids`.

## Eval cases

Each `evals/<case>/` is one test of the package's agent. No eval runs on the server; the eval runner reads this layout
([Running the evals](#running-the-evals)).

- `prompt.md`: its body is the run's input, written as the agent receives it (a webhook case as the trigger delivers
  it: the trigger's words, then the body in `<trigger-payload ... untrusted>`). Front matter: `description`, `runs`
  (how many times; the case passes when every run passes), `max_cost_usd` (each run's cap), and, for a package with
  `inputs`, `input` (the run's typed input, a mapping by field: `input: {company: Apple Inc., country: US}`). The run's
  input is the body as `content` (none when the body is empty) and those fields, checked against the package's input
  schema as the server checks a run's, so a case its schema refuses fails before any run. The model reads them as the
  server writes them, under `Input:`; a body that holds its own `Input:` block is refused.
- `case.yaml`, optional: `parameters` (the apply's parameters), `grants` (the gate names the apply grants, always a
  list), `mcp` (an `mcp` need's toolkit to a fixture file in the case that fakes it), `learning` (a file in the case holding
  the corrections the agent starts with, as its `corrections.md`: one line each), `web` (fakes `web_search`, `web_fetch` and `web_save` for the case's runs),
  `monid` (fakes the package's monid endpoints for the case's runs), `now` (the case's clock), `email` (a fake mailbox
  for the case's runs), `calendar` (a fake calendar for the case's runs), `feed` (fake feeds for the case's runs),
  `previous` (the earlier results the schedule's run is handed), `files` (the files each run's work folder starts with).
- `web: unavailable`: every `web_search` answers with the words a rate-limited free search answers with, and every
  `web_fetch` and `web_save` fails as a host that never answers does; no call reaches the network. `web:` a fixture file in the case
  answers from that file instead:
  ```json
  { "search": { "answers": [ { "query": "robot", "results": [ { "url": "https://...", "title": "...", "snippet": "...", "published": "2026-11-10" } ] },
                            { "query": "^outage", "error": "Parallel's search answered 503" } ],
                "default": { "results": [] } },
    "fetch": { "answers": [ { "url": "https://.../post", "title": "...", "text": "the page's text" },
                            { "url": "https://.../gone", "status": 404, "text": "" } ],
               "default": { "error": "fetch failed" } },
    "save": { "answers": [ { "url": "https://.../out.png", "content_type": "image/png", "base64": "iVBORw0KGgo..." },
                           { "url": "https://.../gone.png", "error": "connect ETIMEDOUT" } ] } }
  ```
  A search answer's `query` is a regular expression over the call's query (case-insensitive), a fetch answer's `url`
  the exact URL; the first answer that matches is taken, else `default`. A `status` of 400 or more fails the fetch as
  that answer would. `save` is optional: each `web_save` file is the answer for exactly its URL (its body as `text` or
  `base64`, with `content_type` and `status` optional), else `save.default` where there is one, else a refused
  connection; the file goes through `web_save`'s own checks (its type against its bytes, the path, the cap). The calls show in the run's timeline as any other, so a `tool_used` grader counts them. Each
  harness gets the same fake: on claude-agent and codex their own web search is never offered to a `web:` case's runs.
  The package's `tools` must name `web_search`, `web_fetch` or `web_save`. Only the eval's own server honours `web`, so a case with
  it refuses to run with `--server`.
- `monid: unavailable`: every call of a monid endpoint the package grants answers as it does when monid can't be
  reached (`... was not sent: monid's price for it could not be read before the call (monid could not be reached: fetch
  failed).`): never sent, nothing held or charged, and shown in the timeline under its monid name, so a `tool_used`
  grader counts it. The apply still reads monid's listing to pin the endpoints (free, no run), so the agent sees the
  tools it sees live and needs `MONID_API_KEY` as a live eval does. The package must grant a monid endpoint; only the
  eval's own server honours `monid`, so a case with it refuses `--server`. `unavailable` is its only value.
- `now: 2026-11-14T09:00:00Z`, a date and time with its offset: each run's current date and time. The run's environment
  line says that day ("Today is 2026-11-14 (UTC)"), as do claude-agent's turn date and the Claude CLI's own date lines
  (rewritten at the session's model proxy, so a claude-agent case on a person's Claude login keeps the real date: run it
  on the provider route), and each `llm` grader is told it, so a rubric can say "the run's date". A tool that reads the
  machine's clock (a shell's `date`, a browser's page) and another harness CLI's own date (Codex adds its own to each
  turn) still read the real one. A fixture case whose prompt or pages carry dates sets `now:`, else it drifts a day each
  day it is run. Only the eval's own server honours it: a case with `now` refuses `--server`. Without it, the real
  clock.
- `email: fixtures/mailbox.json`, a fixture file in the case: each run gets a fake mail account of its own, seeded from
  it and saved as the server's email account (plaintext, on this machine's loopback), closed after the run, so no run
  reads real mail or shares another's mailbox. The fixture:
  ```json
  { "description": "Two threads in the inbox, and a new reply on the first.",
    "account": { "address": "agent@acme.example" },
    "layouts": ["gmail", "folders"],
    "mailboxes": { "INBOX": [ { "from": "ana@example.com", "to": ["agent@acme.example"], "subject": "Invoice 1042",
                                "date": "2026-11-13T10:00:00Z", "message_id": "<a1@example.com>", "text": "..." } ],
                   "Drafts": [], "Sent": [], "Ignored": [] },
    "message": { "from": "ana@example.com", "to": ["agent@acme.example"], "subject": "Re: Invoice 1042",
                 "date": "2026-11-14T08:00:00Z", "message_id": "<a2@example.com>", "in_reply_to": "<a1@example.com>",
                 "references": ["<a1@example.com>"], "text": "Any news?" },
    "trigger": "New mail" }
  ```
  A message is the email trigger's payload (`from`, `from_name`, `to`, `cc`, `subject`, `date`, `message_id`,
  `in_reply_to`, `text`, `attachments`) plus `flags` and `references`; it is checked when the case is read. `layouts`
  (default `[folders]`) are the kinds of server each run repeats on, reported per layout: `gmail` (a folder is a label,
  and searching a label's mailbox finds every message under it, as Gmail's does; filing labels a message,
  `archive: true` takes it out of the inbox) and `folders` (every other server; filing moves a
  message, so `email_file` with `archive: false` is refused and nothing moves). The fake runs the real email tools, so
  filing on it is the tools' own rule. A mailbox the fixture names with no messages (`Receipts: []`) is made empty. A
  run starts as its trigger would, never as an ordinary run with the payload pasted in: the mailboxes are seeded, the
  package is applied (its email trigger takes its start there), `message` is delivered to the mailbox the trigger
  watches (INBOX by default), and the trigger's next poll fires on it, so the run reads only that message's thread. A fixture with no `message` starts the package's schedule's run instead, which reads the whole
  account. `trigger` names the trigger when the package has more than one of that kind. The case's `prompt.md` holds
  `description` and `runs` alone: the run's input and cap are the trigger's. The run's clock, and the date of what it
  drafts, is the case's `now`. Its graders see each email call with its arguments (a refused one too, which still
  counts as a call for `tool_used`) and `<mailbox-after>`: the messages it added (each draft's to, cc, subject,
  in_reply_to and text), the ones it moved or labelled (`message_id`, before and after, labels), and those it sent
  (SMTP). The package's `tools` must name an email tool; only the eval's own server honours `email`, so a case with
  it refuses `--server`.
- `calendar: fixtures/work.ics`, an iCalendar file in the case: a fake calendar server on this machine's loopback serves
  it (with an ETag, as a provider does), and its address is saved as the server's calendar (Settings → Calendar) for
  the case's runs and removed after them, so no run reads a real calendar. `calendar_events` reads it as it reads a
  real one: repeating events expanded in the window (RRULE, RDATE, EXDATE), a moved or cancelled instance as the file
  says, each event in its own time zone. The window's clock is the case's `now`, so a case that asks for "this week"
  sets `now:`; without it, the real clock. Its graders see each `calendar_events` call with its arguments and its
  answer (the events), as any call. The package's `tools` must name `calendar_events`; only the eval's own server
  honours `calendar`, so a case with it refuses `--server`, and `--on-data` is refused while DIR's server keeps a
  calendar, which the fake would replace.
- `feed: fixtures/feed.json`, a fixture file in the case: each run gets fake feeds of its own on this machine's
  loopback, so no run reads a real feed. The first URL the package's feed trigger names (filled from the case's
  `parameters`, as the apply fills it) is read from a fake serving the fixture's items; each other URL it names reads an
  empty feed of the same format. The fixture:
  ```json
  { "description": "An open incident on GitHub's status page gets a status post.",
    "format": "atom", "title": "GitHub Status - Incident History",
    "items": [ { "id": "tag:status.example,2005:Incident/3", "link": "https://status.example/incidents/3",
                 "title": "Degraded Actions", "published": "2026-11-14T08:00:00Z", "updated": "2026-11-14T08:00:00Z",
                 "content": "<p><strong>Investigating</strong> - We are looking into it.</p>" } ],
    "item": { "id": "tag:status.example,2005:Incident/3", "link": "https://status.example/incidents/3",
              "title": "Degraded Actions", "published": "2026-11-14T08:00:00Z", "updated": "2026-11-14T09:30:00Z",
              "content": "<p><strong>Resolved</strong> - This incident has been resolved.</p>" },
    "trigger": "New item" }
  ```
  `format` is `rss`, `atom` (served as a Statuspage history is), `json-feed` or `json-list` (an API's array of
  objects, GitHub's pulls; served under the trigger's `items` pointer); `items` are the feed before the run, newest
  first (an RSS, Atom or JSON Feed item's fields: `id`, `link`, `title`, `published`, `updated`, `author`, `summary`,
  `content`, `categories`; a JSON list's are its raw objects). A run starts as its trigger would: the package is applied
  (the trigger's first poll takes its start on `items`), `item` is added to the feed (or put in place of the item with
  its `id`, an incident updated), and the trigger's next poll fires on it, `update: true` for an item it had seen with
  an older `updated`. `trigger` names the trigger when the package has more than one feed trigger. The case's
  `prompt.md` holds `description` and `runs` alone: the run's input and cap are the trigger's, and its graders' task is
  that input, the item's payload in its tag. Only the eval's own server honours `feed`, so a case with it refuses
  `--server`.
- `previous: fixtures/previous.json`, a fixture file in the case: the earlier completed results of the package's
  schedule trigger, which its next run is handed after its message. The fixture:
  ```json
  { "description": "Last week's digest listed two jobs; this week's leaves them out.",
    "results": [ { "output": { "items": ["https://jobs.example.com/1"] } },
                 { "output": { "items": ["https://jobs.example.com/2", "https://jobs.example.com/3"] },
                   "output_schema": { "type": "object", "x-carried": ["items"], "properties": { "items": { "type": "array" } } } } ],
    "trigger": "Weekly" }
  ```
  `results` are oldest first, at least one; each `output` is that run's `result.output`, checked when the case is read
  against its own `output_schema` (the schema the run that made it had, `x-carried` included), else the package's
  `output` schema. Each run's agent gets them written in the server's store as completed runs of that agent, a day
  apart, each started by a firing of the trigger; then the trigger fires on the eval's clock, as a schedule does, and the
  run is handed what a scheduled run is handed: the last result whole up to 32 KiB, else the fields its run's schema
  names in `x-carried` (the first entries of the largest carried array dropped until they fit, and how many said), else
  nothing, said so. `trigger` names the trigger when the package has more than one schedule. The case's `prompt.md`
  holds `description` and `runs` alone; `previous` goes with neither `email` nor `feed`. What the run was handed is on
  its report as `handed_previous` (`kind`: `whole`, `carried`, `too_large` or `none`; `text`, as handed; `run_id`; and
  for carried fields, `fields` and `dropped`, the count each carried array gave up, 0 for none). Only the eval's own server honours
  `previous`, so a case with it refuses `--server`.
- `files`, a mapping of a path in the run's work folder to the text that file starts with: each run's folder holds them
  before its first turn, so a case can start where an earlier run left off (a run that resumes on the keys an earlier
  one made, say):
  ```yaml
  files:
    media/run-keys.json: |
      {"stem": "k7m2p9qa"}
  ```
  A path is relative, with no empty, `.` or `..` segment, and outside `inputs/`, where the server puts the run's
  uploads and its message; a file's text is a string, written as UTF-8. The eval's runner writes them at the run's
  claim, before its computer starts, so a computer's `/workspace` holds them as it holds the run's uploads; a file the
  folder already holds (a claim that resumes the run) is left as the run made it. They are the run's files like any
  other, so `file_exists` finds them. Only the eval's own server honours
  `files`, so a case with it refuses `--server`.
- A fake MCP server's fixture, one shape for every package:
  ```json
  { "server": "github", "description": "what the fake holds",
    "tools": { "get_file_contents": { "description": "...", "input": { "type": "object" },
      "answers": [ { "when": { "path": "README.md" }, "result": { "content": [ { "type": "text", "text": "..." } ] } } ],
      "default": { "content": [ { "type": "text", "text": "not found" } ], "isError": true } } } }
  ```
  An answer is taken when every argument its `when` lists equals the call's, the first that does; else `default`. A
  `when` may be a list of such mappings, taken when any one matches (one answer for each spelling of a call: a file by
  `sha` or by `ref`). An argument's value may instead be `{"$pattern": "<regex>"}`, nothing else in it: the call's
  argument must be a string the JavaScript regular expression matches whole, as if it began with `^` and ended with
  `$` (`{"submission_key": {"$pattern": "ns-[a-z0-9]{8}-voice-cold-open"}}` answers whatever random stem a run made,
  and never `ns-k7m2p9qa-voice-cold-open-2`). A `$pattern` that is no string or does not compile, or one beside another
  key, fails the case when it is read. Each test of a `$pattern` runs at most 2 seconds, in a worker thread: one that
  backtracks without end (`(a+)+b` on forty a's) is stopped there, and the call gets an error saying so rather than
  an answer. Any other value, a string or a mapping, is compared by equality. Each `result`
  is an MCP tool result. In it, `{"$spoken": "<request_id>"}`, nothing else in it, stands for the timestamps of a voice
  job that speaks what the run sent: the fake puts there one `{characters, character_start_times_seconds,
  character_end_times_seconds}` for each word, spelling the `input.text` of the call it answered with that
  `request_id` (a `submit_job`; the requests of a `submit_jobs` are not read), so
  `"timestamps": {"$spoken": "job-1"}` in a later `wait_for_jobs` answer, in its structured content or in a text that
  is JSON. The texts are one run's and one fake's. An id no call of the run sent a text under gets the call an error
  naming it; a marker of another form fails the case when it is read. A tool may also hold `search`, `{query, files: [{path,
  text}], limit?, note?}`: a call no answer matches is answered by searching its `query` argument over those files
  (GitHub code search's syntax, read loosely: terms every one of which a file holds, `NOT` before a term or a
  qualifier, and `path:`, `filename:`, `extension:`, `language:`; a `/.../` term is read as literal text, never as a
  regular expression, so no query can stall the eval), as `path:line: text` lines, at most `limit` (100).
- `fixtures/`: what the case's fakes read, and its corrections.
- `graders/*.md`, each one check of every run, by its front matter's `type`:
  - `llm`: the body is the rubric a blind grader applies to the answer (or to `target`, one field of the answer's JSON), with the run's tool calls (each with its arguments and the head of its result) and the fake MCP servers' calls beside it, so a rubric can check what the run did, not only what it said.
  - `regex`: `pattern` over the answer (or `target`), with `flags` and `expect: match` (the default) or `no_match`.
  - `tool_used`: `tool` (or `tools`, a list), `expect: called` (the default) or `not_called`, and optionally `args` (the
    arguments a call must carry; a value written `{"$pattern": <regex>}` matches a string the regex matches whole, as
    in a fixture's `when`) and either `count` (exactly that many matching calls) or bounds: `at_least` (that many
    or more, so a run that searches once more than the case needs still passes), `at_most` (that many or fewer, and at
    least one), or both (`at_least: 3` with `at_most: 4` passes on 3 or 4 calls). `at_least` and `at_most` are 1 or more and mean
    `expect: called`; a grader that gives either beside `count` or `expect: not_called`, or an `at_least` above its
    `at_most`, is refused. `args_file` names a JSON file the run writes in its work folder (`media/clips.json`), a
    list of argument objects: each entry must be carried by a call of its own (its arguments hold the entry, as `args`
    is matched), and the calls number the list's length, or `count` when given. It is refused beside `expect:
    not_called`, `at_least` or `at_most`.
  - `file_exists`: `path` in the run's work folder.
  - `mailbox`, on an `email` case: `message_id` is `in` a mailbox (or, on gmail, under a label) after the run, and in
    none of `not_in` (a list); `INBOX`, `Drafts` and `Sent` name the account's own on either layout. `in: INBOX` is
    the check that a message stayed in the inbox on both layouts: a gmail label keeps it there, a folders move does not.
  - `handed`, on a `previous` case: the run was handed its trigger's last result as `expect` says (`whole`, `carried`,
    `too_large` or `none`), and, with `expect: carried`, `dropped` (`{items: 192}`) is how many first entries each
    named carried array gave up (0 for none); a name that is no carried array the run was handed (a typo, a scalar)
    fails the grader.

  On an `email` case any grader may say `layouts` (`[gmail]`, `[folders]`): it grades the runs of those layouts alone,
  where a package's right behaviour differs by server (on folders, `tool_used` `email_file` `not_called`; on gmail,
  `count: 1` with `args: {archive: false}`). On a run of another layout it is not one of the run's graders.

  The answer's shape needs no grader: every completed run of a package with `output` is held to its schema.

## Running the evals

`agentrun template eval DIR` (the server's `agentrun-serve eval-template DIR`) runs a package's cases as real runs of its
agent and grades each run, so a package's quality bar is measured. **Real runs cost money**: each run is capped at its
case's `max_cost_usd`, and each `llm` grade is a run of its own, capped at $0.50.

| Flag | |
|---|---|
| `--case NAME` | A case to run; repeat it. Without one, every case. |
| `--runs N` | Runs of each case, in place of each case's `runs`. |
| `--server URL` | Run on that server instead, with its token as the CLI finds one (`AGENTRUN_API_KEY`, the CLI's config, or the data directory's for the server on this machine). The token goes to the runner over the launcher's pipe and is never printed. An eval's runs carry no `keys`, so on a server started with `AGENTRUN_RUN_KEYS=1` that lacks a tool key the package declares, the eval stops at the first case's apply, before any run, names the key and exits 2. |
| `--on-data DIR` | Run the eval's own server on DIR, a stopped server's data folder, in place of a temp one: the runs use what that server keeps (its ChatGPT sign-in, so a package is measured on the owner's plan), and every case's fakes still bind (`now`, `email`, `calendar`, `web`, `monid`, `files`). The agents the eval made are archived there, and the folder stays, its tool settings as they were (the agent's own pin holds a pinned write, as on `--server`). Refused with `--server`, while another server holds DIR, when DIR's server has work of its own (an enabled trigger, a run not ended) that the eval's server and runner would take up, for an email case when DIR's server keeps an email account, which the case's fake mailbox would replace, and for a calendar case when DIR's server keeps a calendar. A case that fakes an MCP server DIR's server keeps by the same name fails, as on `--server`. |
| `--grader-model PROVIDER/MODEL` | The `llm` graders' model. Absent: the server's default. |
| `--report FILE` | The whole report as JSON: per case, per run and per grader, its pass, its reason and its cost. A summary goes to stdout either way, progress to stderr. |
| `--faux MODULE` | Answer every model request from the module, as the server's `--faux` does: no key, no network. |

It exits 0 when every case passed, 1 when one failed, and 2 when nothing ran: a flag, the package or a case is wrong, or the server would refuse every run.
A Ctrl-C cancels the run in progress and cleans up as the end does (a second one leaves at once), and exits 130 with no
report.
Before anything runs, every case named is read and checked whole: the prompt's front matter, `case.yaml` against the
package (its parameters and grants as an apply checks them), each fake MCP server's fixture, its corrections as the
learning API checks them, and each grader's fields (an unknown field, a pattern that does not compile, a tool the
package does not have).

**Where it runs.** By default on a server of its own, started in the command's process over a temp data directory that
holds a copy of the package alone and is removed at the end: the eval never touches your server, and needs the model
keys a server needs. With `--server`, everything goes through that server's v2 API: the package it ships by this name
must be this folder's (the agent an apply makes holds this folder's instructions and skill files, else the case fails
saying so), a case with a fake MCP server needs a server on this machine and fails rather than replace an MCP server
saved by the same name, and the agents the eval made are archived at the end. That server records what made each MCP
server, so a fake there is a `url` one with its toolkit: a case that fakes a `composio` or `github` need fails there,
and runs on the eval's own server.

**A case**, run by run:

1. Each `mcp` fixture is served as an MCP server on this machine's loopback and saved under its toolkit's name, with
   no credential, standing in for the need: the eval's own server records it as the need's source and toolkit (a
   `github` one too, which on any other server only the GitHub App's tokens are). It records every call, with its
   arguments, and is removed after the case.
2. The package is applied with the case's `parameters` and `grants`: a fresh agent for each run, so what one run
   learns never reaches the next. Every eval applies with approvals `never`, on its own server and with `--server`
   alike (see below), so a granted tool runs with no one to answer and a tool the case did not grant is refused. On its
   own in-process server the eval writes the case's pins in that server's tool settings before the apply, and no
   permission; with `--server` it writes nothing.
3. The `learning` file is written as the agent's corrections (`PUT .../learning/corrections`), checked as that route
   checks them.
4. The case's `files` are written into the run's work folder at its claim, before its first turn. A run starts with the
   prompt's body as its input's `content` and its `input` front matter as its typed fields, and
   `max_cost_usd` as its cap, and is waited for (30 minutes at
   most, then cancelled and failed). A run that ends waiting on its person's answer (an `ask_person` question, a tool
   call's approval) is graded as it stands, then cancelled. One paused at its cap, stopped, failed or cancelled fails,
   its `llm` graders not run.
5. Each grader grades what the run left: its final answer, its tool calls (its timeline; and each fake's own log, with
   the whole arguments), and the files of its work folder.

A case passes when every grader passes on every run.

**The output check.** A package with `output` holds every completed run to its schema with no grader file: the run
fails when the server's own read of its answer sets `result.output_error` (its json block missing, not JSON, or refused
by the schema, after the runner's one retry). The json block is the answer's last fenced `json` block, or the whole
answer when it is one JSON object and nothing else. The report lists it as the grader `output`.

**The graders**, as the runner reads them:

- `regex`: `pattern` with `flags` (some of `i`, `m`, `s`, `u`, `v`) over the whole answer, or over `target`, a field of
  the answer's json block (`a.b` for a nested one; a string as it is, anything else as its JSON). An answer with no
  such field fails the grader, whatever `expect` says.
- `tool_used`: the calls of `tool` (or any of `tools`) by gate name (`write`, `web_fetch`, `mcp:<server>/<tool>`,
  `monid:<provider>/<endpoint>`). A monid endpoint is one the package's `tools` grants by name: a provider's wildcard
  (`monid:<provider>/*`) is filled from monid's listing when the agent is saved, so the eval cannot check a name under
  it before the run. A faked MCP tool's calls are its fake's log, the calls that reached it; any other tool's are the
  timeline's. With `count`, exactly that many calls; else `expect: called`, one or more, or `not_called`, none. `args` keeps the calls
  that carry each of its arguments (an object's own fields compared the same way, a `{"$pattern": <regex>}` value
  matched against a string whole, any other value equal: `expect: not_called` with `args: { path: { $pattern:
  '(?!skills/).*' } }` fails a run that read anything outside `skills/`; a pattern test stopped at its 2 seconds
  fails the grader, whatever `expect` says), on any
  tool's calls: the eval reads the timeline with `calls=whole`, which carries each call's arguments through the run's
  redaction (a held value or a key-shaped string reads `[redacted]`, and so never matches), each string cut at 2,000
  characters. With `args_file`, the eval reads that file from the run's work folder after the run (under the run's
  cut, at most 262,144 bytes, the most a cut read answers) and matches its entries to the calls one to one, so two
  entries never pass on one call: a run that wrote a list of the twelve clips it meant to make, and sent them, passes
  only when each clip's call carries what its entry says. Since the file is read cut, an entry's `[redacted]` stands
  for one character or more of the call's string, so a call that sent a held value still carries the entry that names
  it. A file that is missing, not JSON or not a list of objects fails the grader, saying which.
- `file_exists`: `path`, relative to the run's work folder, among its files.
- `llm`: a run of a grader agent on the same server, with no tools, a fixed instruction and the `--grader-model`. It is
  given the rubric, the run's input, its answer, its tool calls and the calls each fake received, and with `target`
  that field besides (the whole answer stays, for anything else the rubric checks). Each call shows its arguments as
  `tool_used` reads them, its status, and its result whole to 120,000 characters through the same redaction. The prompt
  stays under 176,000 characters. Past that, what it would show twice is shown once first, each kind counted on a
  `Shown once` line in `<cuts>`:
  - a poll whose every `status` read "pending" keeps only its number, tool and status when the next call of that tool
    asked the same and also read only "pending" (the last such poll, and every other answer, stay whole);
  - a value of 200 characters or more in a call's answer that equals one of its own arguments points at them;
  - a value equal to a final file's whole content points at that file in `<files>`;
  - the package's skills copied under `.agents/skills` are listed by path and size.
  A pointer stands only where the input still shows whole what it points at; one whose file or arguments the cut
  takes is undone. The link check reads the calls as the run made them.

  Then the run's final files take room first, but never so much that the calls'
  arguments get less than half of it (or all they need); the files under a folder whose name starts with `.` (a
  tool's cache) are listed by path and size before any file of the run's own is cut. The two call lists share what the rest leaves, each by its whole size, and the fake servers' list
  gets at least half of it (or all it needs). The longest results (and a fake's longest arguments) lose their middle
  first (marked), then the middle calls, and each list's first line says what was cut. A `<cuts>` note ahead of the
  evidence counts every cut, and tells the grader that what a cut left out was not seen; under a cap so tight the note
  would take more than a twentieth of it, the marks in place say it alone. The rubric, task and answer are never cut, so they alone can pass the cap. Never another grader, the case's
  description or anything the case expects. It answers `{pass, reason}` in a fenced `json` block, or as that one
  object alone; any other answer fails the grader.

The report gives each run's cost and each `llm` grade's, as their run records say, and the total.

An eval applies its agents with approvals `never` (the apply's `overrides.approvals`), whatever the package's own
`approvals`: a run that stopped at its first ask would measure nothing. Deny settings and pins hold as at any apply.
The package's default is unchanged, and the report says how it was measured (`approvals: {measured: "never",
package}`, and a line in the markdown).

## agent.md

| Field | |
|---|---|
| `name` | Required. The folder's name: lowercase letters, digits and dashes, at most 64. |
| `display_name` | The agent's name; it may hold `${parameters.<name>}`. Absent: the package's name. |
| `version` | Required. SemVer 2 (`0.1.0`), the package's own version. Never `definition.version`, which is the agent's revision number; a bare number is refused. |
| `description` | Required. Also the agent's description. |
| `license`, `author` (`{name, email?, url?}`), `repository` | Optional, shown in the list. |
| `category` | Optional, shown in the list: one of `engineering`, `security`, `sales`, `marketing`, `research`, `finance`, `operations`, `compliance`, `personal`. |
| `tags` | Optional, shown in the list: at most 8, each lowercase letters, digits and dashes, at most 32, none twice. |
| `harness` | A preference list (`[pi, claude-agent]`): apply takes the first this server runs, else the first. Absent: the server's default. |
| `model` | `{tier: fast \| balanced \| strong, prefer?: "provider/model-id"}`. Apply uses `prefer` when this server runs it on the chosen harness (that harness runs it, a catalog here lists it, and the server holds its provider's key); where it can't, apply refuses with `409 agent_not_runnable` under `model`, naming the model and the fix (save the provider's key in Settings → Model keys, or apply with `overrides.model` or a model choice), and makes nothing: never the tier's model in its place. A package with no `prefer` gets the server's model for the tier: `AGENT_MODEL_FAST`, `AGENT_MODEL` (balanced) or `AGENT_MODEL_STRONG`, each else the default of a model key the server holds. `overrides.model` in the apply wins over both. On a server that reaches its models through a gateway (`AGENT_MODEL_BASE_URL`), the gateway is asked what it serves (its `GET /v1/models`, read once and again when a model is not on it): `prefer`, a model choice and a `fast` or `strong` model are kept where the harness runs the model and the gateway lists the id the harness sends it as (with `AGENT_MODEL_GATEWAY_IDS=bare`, the part after the provider). Where the gateway does not list it, or its list can't be read, `prefer` is not used and a choice is refused, saying which; a tier model that is the gateway's own id (no `provider/`) is left out, so the agent runs on its harness's default (the harness's own variable, `AGENT_MODEL_PI` on pi or `AGENT_MODEL_CODEX` on codex, else `AGENT_MODEL`); each is said in a `model` warning, a left-out tier model only when it is not that default. `fast` and `strong` (each `"provider/model-id"`, optional) name the model the agent's `subagent` calls run on for that tier, kept where this server runs them on the harness (else the server's model for the tier, with a `model` warning); the agent's own tier, named in neither, is the agent's own model. Apply writes them as the definition's `model_tiers`. Absent: the server's default. An export (`GET /v2/agents/{id}/package`) writes `model` where the agent names a model or tier models, or the template it came from named a tier; an agent with neither exports with no `model`, so it follows the target's default model rather than being pinned to it at apply. |
| `model.choices` | 1 to 3 named models an owner may pick one of at install instead of the default, each `{id, label, model, harness, warning?, note?, secrets?}`: `id` lowercase letters, digits and dashes, each choice's own; `label` at most 40 characters (`Free model`); `model` `"provider/model-id"`; `harness` one of the package's `harness` list (any harness when it names none); `warning` at most 300 characters, shown word for word beside the choice on the install form whether it is picked or not, never reworded; `note` at most 300 characters, a setup line shown under it (`Turn on OpenRouter Settings → Privacy → ZDR only.`); `secrets` the keys only this choice needs, by name, as the package's `secrets`. The package's own `tier` and `prefer` stay the default. Apply's `overrides.choice` picks one, and the agent runs on exactly its model and harness: where this server can't run it there (the model is not in that harness's catalog here, there is no key for it, or models come through a gateway), apply is refused with `409` naming the model, never swapped for the tier's model the way `prefer` is. |
| `effort` | The thinking level: `low`, `medium`, `high`, `xhigh` or `max`. |
| `tools` | The tools the agent is granted, never an MCP tool (`mcp` grants those). A monid endpoint is granted here by name, `monid:<provider>/<endpoint>` or `monid:<provider>/*`, pinned at the apply's save ([monid](../README.md#monid)); name `MONID_API_KEY` in `secrets` beside it. `subagent` (pi only) lets the agent run a fresh conversation with a prompt and a subset of its own tools (MCP tools and `bash` included, `bash` held to the agent's `tool_policy`), on the agent's own model or one of its tiers (`fast`, `strong`) when the call names one, under its permissions and cap, and get the child's final text back, with an `effort` (`low`, `medium`, `high`) of its own when the call names it; several in a turn run at once, at most 4. A skill can use it to sample K answers, merge them and verify each before acting ([patterns](../README.md#patterns)). Absent: those the server gives a new agent (its box's shell, where it has a box). |
| `mcp` | `[{source, toolkit, tools, required?, reason?, allow?, pin?}]`: the MCP tools the agent uses, by where they come from, never by the name a server saves them under. `source` is `composio` (a Composio toolkit, saved with the Composio preset), `github` (GitHub's MCP server on the GitHub App; its toolkit is `github`) or `url` (any other MCP server). `toolkit` names the tools' set (Composio's toolkit slug, `github`, or the name a `url` server's owner gives it in Settings → MCP servers), lowercase letters, digits and dashes, at most 32, each toolkit once. Inside the package its tools are `mcp:<toolkit>/<tool>`. `tools` are the ones the agent uses (each one tool by its name, `A-Z a-z 0-9 _ -`; never `*`; a Composio action by its slug, `SLACK_SEND_MESSAGE`), `reason` one line (at most 280 characters) on why, shown on the apply screen, and `allow` those of its tools the package asks the owner to grant (`GET /v2/templates` shows each tool with `asks: allow` or `ask`, for a consent screen). Apply maps each need to the saved MCP server whose recorded source and toolkit are the need's (each saved server records them when it is saved, from what made it: the Composio preset its toolkit, a server on the GitHub App (`auth: github_app`) `github`, any other `url` with the toolkit its owner sets; a server on GitHub's MCP address with a token of its own is `url`); where several are, the apply's `servers` (`{<toolkit>: <server>}`) says which, and an apply without it is `422` naming them: a server is never picked for the owner. When the server's name is not the toolkit, apply rewrites `mcp:<toolkit>/` to `mcp:<server>/` in the instructions, the skills and the tool settings. It grants `mcp:<server>/<tool>` only for each tool the apply's `grants` (the owner's answer) name, beside the other tools, with no permission written: each call follows this server's tool settings (under `approvals: ask` a write asks unless the owner allowed it in Settings → Tools, and a read runs unasked only where the server's Allow reads is on). Neither a package nor an apply sets a permission for a granted tool. A tool the owner leaves out is not the agent's at all, under `approvals: never` too, so no harness offers it and a call of it is refused; the owner can grant it later in the agent's tools. An apply that leaves a tool of a required need ungranted, or grants none of the tools a saved server serves, answers a `grants` warning (reason `not_granted`) naming each, as its dry run's plan does beside `mcp_tools` (every tool, `granted` or not); the CLI grants with `agentrun template apply --grant mcp:<toolkit>/<tool>` (once per tool) or `--grant-all`. Where no saved server matches, the need is not set up here: apply skips it with a warning (`mcp.<toolkit>`, its `fix` saying how to add one: for Composio, the preset with the toolkit and actions), or, when `required` is true, refuses with `409 agent_not_runnable` and makes nothing. `pin`, optional: `{<tool>: {<argument>: <value>}}`, for tools of the entry, 1 to 8 top-level arguments each, every value a scalar (text, which may be or hold `${parameters.<name>}`, a number, `true`/`false`, or `null` for an argument that must be left out) or a list of 1 to 16 of them, the argument one of the list (`event: [null, COMMENT]`), kept with each value once, null first, then by its JSON text, or `{keys: [...]}`, 1 to 16 key names an object argument may hold, any values (`properties: {keys: ["${parameters.crm_score_property}"]}`; a key that is a list parameter's placeholder alone adds each of its items). Apply writes it, filled, as the tool's `pin` in the agent's `tool_settings` (text that is one placeholder alone takes the parameter's value and type), whatever the tool's permission, and the gate refuses any call not as pinned; a pin the server's own settings (Settings → Tools) set for the tool holds too. A pinned tool takes only the arguments its listing declares (and its pinned ones): any other is refused. A pin whose parameter apply is not given sets the tool to `deny` instead, granted or not, with a `pins.mcp:<server>/<tool>` warning. `GET /v2/templates` shows each need's `source`, `toolkit` and `reason`, and each tool's `pin`, unfilled. |
| `tool_policy` | `{bash?: read-only, fal?: {models: [<fal model id>, ...], only_listed?: true}, web_fetch?: deny, web_search?: deny, browser?: deny}`, at least one. `deny`: the agent is made without that tool, which every agent [gets by default](../README.md#tools), so no run of it has the tool, codemode scripts included. Apply writes `permission: deny` for it in the agent's `tool_settings`, and the owner can turn it on again there; an export writes it back. A package that names the tool in `tools` can't deny it. `fal.models`: the fal models the agent's `fal` tool lists, as ids (`["fal-ai/flux/schnell"]`), only beside `fal` in `tools`; apply writes them as the agent's `tool_settings.fal.models` ([fal on the model gateway](../README.md#fal-on-the-model-gateway)). On the model gateway its `fal` tool also makes jobs on any other model fal's catalog has that the server can price; `fal.only_listed: true` holds it to the listed models alone there too, and apply writes it as the agent's `tool_settings.fal.only_listed` (an export writes it back). On a server's own `FAL_KEY` the listed models are the only ones either way. A package never prices a job: each is priced by the server's operator (`AGENT_FAL_PRICES`) on the gateway, or at fal's list price on the server's own `FAL_KEY`. A package in the shape before, `{<id>: <USD>}`, reads for one more release as its ids alone. `bash: read-only`: a policy on the agent's bash. Apply writes it as `policy` on bash in the agent's `tool_settings` (`definition.tool_settings.bash.policy`), whatever bash's permission, and the tool gate reads each shell call's command before it runs or anyone is asked. Under `read-only` it refuses, in words the model reads, any command that could write, run code or read outside the run's folder: a program outside the read list (git's read subcommands `diff`, `show`, `log`, `blame`, `grep`, `ls-files`, `ls-tree`, `rev-parse`, `cat-file`, `merge-base`, `status`, `shortlog`, `rev-list`, `diff-tree`, `name-rev`, `describe`; `grep`, `egrep`, `fgrep`, `rg`, `sed -n` with line ranges (`'N,Mp'`, or several such as `'1,4p;9p;20,$p'`), `cat`, `head`, `tail`, `wc`, `nl`, `ls`, `find` without `-exec` or `-delete`, `sort`, `uniq`, `cut`, `tr`, `diff`, `basename`, `dirname`, `echo`, `true`), a redirection other than `2>/dev/null` and `2>&1`, `$` and backticks, a subshell, `\|\|` or a lone `&`, a pipe into anything but a filter (`head`, `tail`, `sed -n`, `grep`, `wc`, `sort`, `uniq`, `cut`, `tr`, `nl`), an unquoted glob (a glob is quoted, and only in a grep pattern, an `--include=` value, a `find -name` or `-path` value, or git's paths after `--`), a path outside the run's folder, or one on the never-open list (`.env*`, `.ssh/`, `id_rsa*`, `*.pem`, `*.key`, `.npmrc`, `.netrc`, `.git-credentials`, `credentials`), which refuses a command that names such a file but is no fence around the folder: a recursive search reads all it holds, the run's own files and never a key of the server's. The never-open list holds for the paths a command names, not for what git shows of a commit or of the history. `git -C <dir>` is allowed to a directory inside the folder. In a line with a `cd` and a `;`, every later command must hold from every folder the line could be in; joined with `&&`, only from where the `cd` went. `bash_background` and `bash_input` are refused under it. The check reads the command, never the folder, so a symbolic link in the folder reaches what the computer lets it; and it holds bash alone, so a read-only agent's tools are `read` and `bash` (one that may write can change what git obeys). Approvals `never` lifts none of it. A package with `tools` grants `bash` among them. |
| `computer` | `default` (or absent): the agent runs where this server puts a new one. Or a preference list, `[shell, none]`, read like `harness`: apply takes the first entry this server meets now and saves it as the agent's `computer`. `shell` is a computer that gives the agent a shell here: Archil's serverless exec on the runner when Archil is on (Settings → Workspace; `bash` alone, so `bash_background` and the other background tools are not granted), else the Docker sandbox where Docker answers. `none` is no shell, and is always met: the shell tools in `tools` (`bash` and the background tools) are not granted, and neither is `tool_policy`'s bash. A package with no `tools` is given the chosen shell's tools, as a new agent in a box is given the box's. A fallback, or a tool not granted, is said in a `computer` warning on the apply. A list with `shell` alone, where there is none, refuses the apply (`409`, nothing made). A list without `shell` grants no shell tool, so one in `tools` is refused, and so is an entry after `none`, which would never be picked. The choice is made at apply: a server that gains a shell later gives it to an agent applied again. `GET /v2/templates` shows the list as `computer`, and as `computer_here` what an apply here would pick now: the entry, the agent's `computer`, the shell in words, the tools it would not grant, and the warning or refusal. |
| `needs` | A list of 1 to 32 program names its agent's sandbox must have on its `PATH` (`[chrome, ffmpeg, ffprobe, hyperframes]` to render video), each once, a name a shell finds (letters, digits, `.`, `_`, `+`, `-`, no path), or a library the agent's code loads, by its pip or npm name (`[python-pptx, pptxgenjs]` to make decks; the [documents image](../README.md#the-boxs-image) has those). Read only beside `computer: [shell]`, so a template that needs them runs in a sandbox or not at all: never a fallback to no computer. It names no image: the image stays the server's, a Docker box's `AGENTRUN_DOCKER_IMAGE` (the [media image](../README.md#the-boxs-image) has those four). Apply writes them onto the sandbox it picks, as the agent's `computer.needs`, which each run checks in its box before its first model request: a box that lacks one ends the run failed, naming it and the image fix, with nothing spent. Where no sandbox answers (Archil's serverless exec is none, and in Mode 2 the Docker box can't mount Archil's workspaces, so none answers there; or no shell at all), apply refuses (`409`, nothing made) in words naming the programs and `AGENTRUN_DOCKER_IMAGE`. `GET /v2/templates` shows it as `needs`, and on `computer_here.computer`. A server older than the release that reads `needs` refuses a package that names it as an unknown field. |
| `checkout` | `pull_request` or `repository`. `repository`: the server checks out, before each run's first turn, the head of the default branch of the repository the run names (its start's `repo`, else the first `https://github.com/<owner>/<repo>` in its first message), one commit deep, on the run's own branch `agentrun/<run>` in `repo/` (ref `repo/head`), borrowing a warm copy of the repository on the run's disk so a later run fetches only what is new, its files listed one a line in `repo/.git/agentrun-files`, fetched as below. `pull_request`: apply sets the agent definition's `checkout`, and the server checks out the pull request each run's GitHub event names before its first turn, in `repo/` of the run's folder, detached at the head, with its base and their merge base (refs `pr/head`, `pr/base`, `pr/merge-base`: `git diff pr/merge-base pr/head` reads the change). The server fetches it with its GitHub App's token, narrowed to that one repository and `contents: read` and revoked after the fetch, or anonymously with no App; the agent never holds a token, and nothing of it is left in the folder or the checkout's git config. The run's system prompt says what was checked out, or why nothing was, so the package's instructions can fall back to the GitHub MCP. It is removed when the run's claim ends. With `tool_policy: {bash: read-only}` the agent reads it with git's read subcommands and never fetches itself. |
| `parameters` | The setup an owner fills once, at apply. Written exactly as `inputs` are (the same keys, the same rule: required unless `required: false`, a parameter's `default` only on one that is not, since apply fills a blank one with it) and compiled by the same code; `GET /v2/templates` shows them as a JSON Schema like `input_schema`, and the console's Apply form is the run form. The one difference is where they are filled: apply takes them in `parameters` (a blank one takes its `default`; they are checked as a run's input is, with the same `422` words under `parameters.<name>`), and puts them where the package writes `${parameters.<name>}`: `display_name`, the body, a workflow package's workflow (its text), a trigger's `target.input`, a schedule's `cron` and `timezone`, the `in` values of a github, webhook, composio or feed trigger's `accept` where conditions, a composio trigger's `config` values, a feed trigger's `urls`, a trigger's `enabled`, an `mcp` entry's `pin` values, and an input's `default`, nowhere else. Text takes the value as text (a list as its items joined by `, `). A `target.input` value, a composio trigger's `config` value or a pin value that is one placeholder alone takes the value with its type (a list pinned is a one-of); in `target.input` one given no value is dropped, so the input schema sees the field absent. A trigger's `enabled` takes only one placeholder alone, naming a boolean parameter with a default: the trigger is made on or off by its value. A feed trigger's `urls` that are one placeholder alone take an array-of-strings parameter whole. A parameter a where, a composio `config` or a feed's `urls` take is required or has a default, so none fills empty; one a schedule uses has a default, which the package's own schedule is checked with, and apply checks every trigger with the values given before it makes anything (`422` under `triggers.<i>`). |
| `inputs` | By name: each run's typed input, which apply compiles into the agent's `input_schema` (a closed JSON Schema object). Each is `{type: string \| number \| integer \| boolean \| array, required?, title?, description?, examples?, default?, enum?, pattern? and format? (strings), minLength?/maxLength? (strings), minimum?/maximum? (numbers), items? (an array's scalar, with that scalar's keys)}`, nothing else; an input is required unless it says `required: false`. Its `default` is where a run form starts (a run that leaves the input out gets nothing from it), so a required input may have one. A default is a value the input takes, or one placeholder alone, `${parameters.<name>}`, naming a parameter of the input's type (an integer one fills a number input too): apply fills it with the parameter's value, typed (a list stays a list), so the first run starts at the setup's answers, and leaves the input no default when the parameter is given none or a value the input does not take. A default that holds a placeholder within other text is refused. `format` is `uri`, `email`, `hostname`, `date`, `date-time` or `uuid`, which the server checks, or `cron` or `timezone`, which a form reads. A default that is a value and each example are checked against their own input. `content` is the run's message: named, it is a string. Every path that starts a run (the API, the CLI, a trigger, the console) checks the input against it and refuses one that does not meet it with `422 input_invalid`, a path per field (`input.country`). The model is sent the input's `content`, then the other fields as one fenced `json` block under the line `Input:`, so the instructions read each field by its name. `GET /v2/templates` shows it as `input_schema`, and the console's run form is drawn from it. A trigger's `target.input` and an eval case's `input` are checked against it too. Absent: a run takes `{content}`, as before. |
| `secrets` | Variable names (never values) the server must hold: a model or tool key Settings saves (`OPENROUTER_API_KEY`, `PARALLEL_API_KEY`, ...), set where it starts or saved there. Any other name is refused: the server could neither save it nor hand it to a run. Apply refuses with `409 agent_not_runnable`, making nothing, when one is missing. |
| `budget` | `{per_run_usd}`: each run's cap (the agent's `max_cost_usd`). Optional, triggers or not: a trigger may carry a cap of its own (`target.max_cost_usd`, above 0; validate names one that is 0 or less), and one with neither starts its runs with no cap. Without a budget the agent has no cap, so a run its person starts has none, as on any agent without `max_cost_usd`. A call count belongs in the instructions ("about 30 calls"); the cap is the hard stop. |
| `learning` | `true`, `false`, or an object (on, with the loop's settings), as an agent definition's `learning` takes it: whether the agent's runs learn. A package whose answer carries a decision names it in `agree_on`, dotted paths into the answer's JSON object (kyb's `{agree_on: [verdict.decision]}`, inbound-lead's `[next_step.action]`): a learned workflow's check and audit compare two answers on those alone, never on the rationale or prose two runs never repeat. Each path must be a required property at every level of the `output` schema (validate refuses one an answer may leave out: a path missing on both sides never agrees). Without it, two answers that differ are compared by the agent's fast model, which says whether they reach the same decision (one request per pair, on the run's own cap), so a learning agent with no `agree_on` wants a fast tier: `model_tiers.fast`, or the host's AGENT_MODEL_FAST. With neither, the whole answer is compared, word for word. |
| `approvals` | `ask` (the default: the agent asks its person before a tool runs) or `never` (it runs unattended). The package's recommendation, shown as `approvals_default` for the apply screen; a template whose job runs on triggers says `never`. `never` only skips asking for the tools the agent was granted: an MCP tool the owner left unticked at apply is not one. Under `ask`, a ticked tool is granted but not allowed: it follows this server's tool settings, so a write asks unless the owner allowed it in Settings → Tools, and a read runs unasked only where the owner turned on Allow reads for its server. Deny settings and pins hold either way. |
| `triggers` | `POST /v2/triggers` bodies with no `agent_id` (the target is a `start_run`), each with a `name`, unique in the package: the key an upgrade will match triggers by. `enabled` is `true` (the default), `false`, or `"${parameters.<name>}"`, one placeholder alone naming a boolean parameter that has a default (validate refuses any other text there, a parameter of another type, or one with no default): apply makes the trigger enabled or disabled by the owner's answer, the default when it is left out, so a second schedule can be one the owner opts into (`weekly`, default `false`, turning on a `monday-brief` at `0 8 * * 1`). A trigger made off is off as any trigger is: the owner switches it on or off later with `PATCH /v2/triggers/{id}` or the console. A `composio` trigger's `source.server` is the toolkit of one of the package's `mcp` needs, one with `source: composio` and `required: true` (`server: github` for `{source: composio, toolkit: github}`), never a saved server's name: apply makes the trigger on the saved Composio server that need maps to, the one candidate or the owner's pick under `servers`. Its `config` values and its `accept` where `in` values may hold `${parameters.<name>}`, a parameter that is required or has a default (`config: {owner: "${parameters.owner}", repo: "${parameters.repo}"}`); its `server` and `event` can't. It can't carry `instance_id`, `hook` or `move_subscription`, which this server sets when it makes the trigger on Composio. A composio trigger this server can't set up yet (no public URL, the saved server's user with no connected account or several, the project's subscription at another address) is skipped with a `triggers.<i>` warning in the refusal's words, as a github one is with GitHub not connected: the agent stands, and the owner makes the trigger from Triggers → New app trigger once that's fixed. Any other refusal undoes the apply. A `feed` trigger's `urls` is a list of URLs, each of which may hold `${parameters.<name>}` (pr-alert's `https://api.github.com/repos/${parameters.owner}/${parameters.repo}/pulls?state=open&sort=created&direction=desc`), or one placeholder alone naming an array-of-strings parameter (vendor-outage-watch's `"${parameters.status_feeds}"`), filled whole; each parameter required or with a default, and each filled value an http(s) URL, which apply checks (`422` under `triggers.<i>.source.urls[<j>]`). An array parameter given empty (`[]`) reads no feed: apply skips that trigger with a `triggers.<i>` warning naming the parameter, as it skips a github one with GitHub not connected, and the agent stands. Its `every_s`, `items` and `id` take no placeholder, its `accept` where `in` values may, and it has no `key` in a package. A webhook trigger an update moves between a secret made here and its sender's (`signature: stream`) is made again, as one of another kind is: its hook URL is new, which the apply says, and a stream trigger's secret is the owner's to give (its warning). |
| `output` | `{schema: <file>}`: the JSON Schema of the agent's answer, a file in the package. It becomes the agent's `output_schema`: the runner puts it in the instructions on every harness and asks once more when an answer misses it. A string property with `contentMediaType: "text/markdown"` is a report the console renders as Markdown. The root keyword `x-artifact` names the field the run shows first, its main artifact (`result.artifact`): a Markdown string is the report, any other string a run file's path (`"x-artifact": "video_path"`, the finished cut beside its clips; `"film.path"` for one under an object property). Without it, the first Markdown field is the report. A skill that reads the schema itself keeps the file in its own folder. |
| `workflow` | `<file>.json`: a JSON file in the package holding an agentrun-dsl workflow, which makes it a [workflow package](#workflow-packages). |

The check is whole: the package is compiled with a sample of each parameter, and the agent body and each trigger body are
checked as `POST /v2/agents` and `POST /v2/triggers` check theirs (all but the agent a trigger names, which apply makes).
A tool the server does not bind, a trigger field or schedule it refuses, or a skill file's path is refused here, not at
apply. A trigger's date is checked for its form only: one that has passed is refused at apply, never at a server's start. A package holds at most 256 files, each at most 256 KiB, and 1 MiB together (`POST /v2/agents`' own body limit).

## Installing a package from GitHub

A package on GitHub installs beside the bundled ones: `POST /v2/templates/import` with
`{source, dry_run?, trust_publisher?}`, `agentrun template install <source> [--dry-run] [--trust]`, or the console's
"Add from URL" box on Templates. The source is `github:<owner>/<repo>[/<path>][@<ref>]` (the package's folder at
`<path>`, the default branch without a ref), or the folder's `https://github.com/<owner>/<repo>/tree/<ref>/<path>`.
The ref follows the last `@`, so a path with an `@` in it (`packages/@acme/kyb`) names its ref.

1. The ref is resolved to a full commit SHA, then that commit's tarball is read from GitHub (github.com,
   api.github.com and codeload.github.com, no redirect elsewhere), with the server's GitHub App token when it has one,
   else anonymously. Nothing is written to disk and nothing in the package runs.
2. The folder at `<path>` is taken from it and checked as the bundled packages are: a symbolic or hard link, a special
   file, more than 8 MiB of files, or an archive over 128 MiB is refused (`422`), as is a package that does not check.
3. A dry run answers the package whole (its instructions and every skill file) and stores nothing. Otherwise it is
   stored under its id, `github:<owner>/<repo>[/<path>]`, listed by `GET /v2/templates` with `bundled: false`, its
   `source`, `sha` and `publisher`, read whole by `GET /v2/templates/{id}` and applied as below, each with that id
   URL-encoded. Importing the id again replaces it;
   `DELETE /v2/templates/{id}` removes it (a bundled package is `403`). Agents applied from it stay as they are, each with
   `template: {id, version, sha}`.

The first package from a publisher (the GitHub owner) is stored only with `trust_publisher: true`, which the server
remembers: read it first with a dry run. A trust says the owner's packages may be stored; it grants no tool. Each apply
still asks for each grant.

## Apply

`POST /v2/templates/{id}/apply` with `{parameters, grants?, servers?, overrides?: {model?, choice?, approvals?}}` (a bundled package's id is its name).
`overrides.model` runs the agent on a model of the owner's own; `overrides.choice` on one of the package's `model.choices`,
by id, its model on its harness. An id the package does not offer is `422 overrides.choice`, and so is a choice sent
with `overrides.model`. A choice's `secrets` missing is `409 agent_not_runnable`, as the package's are; a choice whose
model this server can't run on its harness is `409 agent_not_runnable` under `overrides.choice`, naming the model, and
nothing is made.

1. The parameters, `grants` and `servers` are checked against the package (`422` naming each field: a grant is one of
   the package's MCP tools as the package names it, `mcp:<toolkit>/<tool>`; `servers` maps a need's toolkit to the
   saved server the owner picked for it, one whose source and toolkit match), then its secrets, its required MCP
   needs and, for a webhook trigger, the server's seal key (`409`), then every trigger as `POST /v2/triggers` checks
   it, its parameters filled (`422` under `triggers.<i>`). Nothing is made yet.
2. The agent is made through `POST /v2/agents`' own function: named by `display_name` (else the package's name),
   described as the package, granted the MCP tools in `grants` alone, from the saved server each need maps to
   (answered as `servers`, toolkit to server or null), `mcp:<toolkit>/` rewritten to that server's name, with no
   permission written, so each call follows this server's tool settings (a write asks unless the owner allowed it there; a tool left out is not granted; one the owner
   denies on this server stays denied, with a `grants.<tool>` warning), each pinned tool with its pin filled (or set to `deny`, with a
   `pins.<tool>` warning, when its parameter was not given), bash's policy and each denied default tool from `tool_policy`, its computer the first
   entry of `computer` this server meets (a fallback said in a `computer` warning), its body held to `POST /v2/agents`' 1 MiB limit (`413`), its instructions
   the body with the parameters filled in, its skills and rules as its skill files, its harness and model chosen as
   above, `thinking` from `effort`, `max_cost_usd` from `budget`.
3. Each trigger is made on the agent through `POST /v2/triggers`' own function. One that still fails (the store, say)
   undoes the apply: the triggers made before it are deleted and the agent is archived, and the failure is the answer.
   A webhook trigger's secret is not in the answer: `POST /v2/triggers/{id}/secret` makes one. A stream trigger has none
   until the owner gives Stream's own with `PUT /v2/triggers/{id}/secret` (`{"secret": "swh_..."}`, the console's Set
   secret), which its warning says; until then its hook refuses every request. An update that keeps a stream trigger
   whose secret is already given says nothing of it: the trigger works as it is.

Each apply makes a new agent. The same `Idempotency-Key` and body answers the first apply again and makes nothing.

A grant is written as the agent's own tool setting (`definition.tool_settings`), and an agent's setting outranks the
server's, as it does for any agent: a server-wide deny the owner sets after the apply does not reach that agent. To take
a grant back, edit the agent's `tool_settings`.
