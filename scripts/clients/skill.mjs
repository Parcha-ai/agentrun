// The agentrun-cli skill, generated with the CLI's command table (generate-clients.mjs): SKILL.md from the template
// below with its slot filled from the table (recipe 5, which names a command only once the table has it), and
// references/commands.md, one entry per command and the skill's only index of them. recipeProblems() is what --check holds the recipes
// to: every `agentrun` command and flag they name is one the CLI has, so the skill cannot teach a command that is gone.
// Each recipe's shell blocks run in order in one directory (packages/agentrun/test/skill.test.mjs), each ending with a
// `# exit N` line that says how its last command exits.

const GLOBAL = ['base-url', 'data', 'help'];
const flagOf = (name) => name.replace(/_/g, '-').toLowerCase();

/** Every command of the CLI: the table's, with the flags follow.mjs adds to some (`--all` on each list command among
 *  them), and the hand-written ones. */
export function allCommands(table, { flags, all, wait, local }) {
  const generated = table.map((entry) => ({
    ...entry,
    flags: [
      ...[...entry.query, ...entry.headers, ...entry.bodyFlags].map((f) => ({ name: `--${flagOf(f.name)}`, value: f.type === 'boolean' ? '' : f.enum ? f.enum.join('|') : f.type.toUpperCase(), type: f.enum ? 'string, one of these' : f.type, required: f.required, description: f.description })),
      ...(entry.hasBody ? [
        { name: '--body', value: 'JSON|@FILE|-', type: entry.bodyTypes.join(', '), required: entry.bodyRequired, description: entry.secretBody ? 'The body, from stdin (-) or a file only: it holds a secret.' : 'The whole body: inline, from a file or from stdin. The flags above win over a JSON body\'s fields.' },
        { name: '--body-type', value: 'TYPE', type: 'string', required: false, description: `The body's type, one of ${entry.bodyTypes.join(', ')}; any other than JSON is sent as given.` },
      ] : []),
      ...(flags[entry.operationId]?.help ?? []).map(([name, text]) => handFlag(name, text)),
      ...(all.listing(entry) ? [handFlag(...all.help)] : []),
    ],
    route: `${entry.method} ${entry.path}`,
  }));
  const hand = [wait, ...local].map((entry) => ({ ...entry, flags: entry.help.filter(([name]) => name.startsWith('--')).map(([name, text]) => handFlag(name, text)) }));
  return [...generated, ...hand].sort((a, b) => a.command.join(' ').localeCompare(b.command.join(' ')));
}

const handFlag = (spec, description) => {
  const [name, value = ''] = spec.split(' ');
  return { name, value, type: !value ? 'boolean' : value === 'SECONDS' ? 'number' : 'string', required: false, description, own: true };
};

const usage = (entry) => `agentrun ${entry.command.join(' ')}${entry.pathParams.map((name) => ` ${name.toUpperCase()}`).join('')}`;
const find = (commands, operationId) => commands.find((entry) => entry.operationId === operationId);

/** Recipe 5's slot: the commands that raise a run's cap and answer a tool call's approval, once the table has them. */
function capRecipe(commands) {
  const raise = find(commands, 'raiseRunCap');
  const approve = find(commands, 'answerApproval');
  const intro = 'A run paused at its spend cap, or waiting for a tool call to be approved, exits 8 with `pending.kind` `budget` or `approval` in out.json.';
  if (!raise && !approve) {
    return [`${intro} This version of the CLI has no command for either yet; look for one among the run commands, and if there is none, the person raises the cap or approves the call in the console (the run's \`console_url\`):`, '',
      '```sh', 'agentrun runs --help', '# exit 0: the run commands, one per line', '```'];
  }
  const lines = [intro, ''];
  if (raise) {
    const field = (usd) => (raise.flags.find((f) => f.name === '--max-cost-usd') ? `--max-cost-usd ${usd}` : `--body '{"max_cost_usd": ${usd}}'`);
    lines.push('A cap too small for the task stops the run before a request it cannot pay for. No request is sent that the cap cannot cover, a cache miss included:', '',
      '```sh',
      `agentrun runs start notes --max-cost-usd 0.05 --body '{"input": {"content": "Write moon.md with everything known about the Moon."}}' --wait > out.json`,
      '# exit 8 once it pauses at its cap: out.json has pending.kind budget, with cap_usd, spent_usd and suggested_cap_usd; 0 if the cap was enough',
      '```', '',
      'Only the person who set the cap raises it: ask them for the new cap (`pending.suggested_cap_usd` is one that lets it go on). Then the run goes on from where it stopped:', '',
      '```sh', `run=$(node -p 'require("./out.json").run_id')`, `${usage(raise).replace('RUN_ID', '"$run"')} ${field(1)}`, 'agentrun runs wait "$run" > out.json', '# exit 0 completed, as in recipe 2', '```', '');
  }
  // answerApproval is left out of the table (resources.json's omit): the server takes that answer from no token.
  if (!approve) lines.push('A tool call waiting for approval (`pending.kind` `approval`) is answered by the person in the console (the run\'s `console_url`): the server takes that answer only from their own session there, never from a token, so the CLI has no command for it. Tell them, then `agentrun runs wait "$run"` once they have.');
  if (approve) lines.push(`A tool call waiting for approval (\`pending.id\` names it) is answered by the person: \`${usage(approve)}${approve.flags.find((f) => f.name === '--decision') ? ' --decision allow' : ''}\` (${approve.summary.toLowerCase()}). The server may take that answer only from the person's own session; a \`403\` means they answer it in the console.`);
  return lines;
}

const RECIPES = (commands) => [
  '## Recipes',
  '',
  'Run them in order, in one working directory: each writes `out.json`, the run as its command printed it, and the next reads it. The last line of each block says how its last command exits.',
  '',
  '### 1. Make an agent from a definition file',
  '',
  '```sh',
  "cat > agent.json <<'EOF'",
  '{"definition": {"id": "notes", "version": 1, "name": "Notes", "instructions": "Do what you are asked, and write what you make to a file.", "skills": [], "tools": ["write", "ask_person"]}}',
  'EOF',
  'agentrun agents create --body @agent.json',
  '# exit 0: the agent; exit 1 with error.code agent_exists: agentrun agents update notes --body @agent.json makes its next revision',
  '```',
  '',
  'Ask the person before you create or change an agent. `agentrun server capabilities` lists the harnesses, models and tools this server has.',
  '',
  '### 2. Start a run with a spend cap and wait for it',
  '',
  '```sh',
  `agentrun runs start notes --max-cost-usd 5 --body '{"input": {"content": "Write notes.md with three facts about the Moon."}}' --wait > out.json`,
  '# exit 0 completed (result.final_answer); 1 failed or cancelled (error says why); 8 it waits on a person (recipe 3)',
  '```',
  '',
  '`--wait` follows the run until it ends or needs a person, and `--timeout SECONDS` stops waiting (exit 1, the run goes on). `agentrun runs wait RUN_ID` waits again; `agentrun runs timeline RUN_ID --follow` prints each step as it comes.',
  '',
  '### 3. Answer a run that asks',
  '',
  '```sh',
  `agentrun runs start notes --max-cost-usd 5 --body '{"input": {"content": "Ask me which region to cover, then write region.md about it."}}' --wait > out.json`,
  '# exit 8: it waits on a person; out.json has pending.kind question and pending.question, what it asks',
  '```',
  '',
  'Answer only what the person told you, or ask them. Then:',
  '',
  '```sh',
  `run=$(node -p 'require("./out.json").run_id')`,
  'agentrun runs message "$run" --content "Europe" --wait > out.json',
  '# exit 0 completed, as in recipe 2',
  '```',
  '',
  '`runs message --wait` waits for the turn of the message it sent, never the turn before it, which a server can go on answering for a few seconds after it takes a message. To wait for a message sent earlier, `agentrun runs wait RUN_ID --message MESSAGE_ID`, with the `message_id` `runs message` answered.',
  '',
  '### 4. Read what it wrote and what it cost',
  '',
  '```sh',
  `run=$(node -p 'require("./out.json").run_id')`,
  'agentrun runs files "$run"',
  'agentrun runs read-file "$run" region.md',
  `agentrun runs get "$run" > out.json && node -p 'JSON.stringify(require("./out.json").cost)'`,
  '# exit 0: files lists each path, read-file prints one file, cost.usd is what it spent and cap_usd its cap',
  '```',
  '',
  '`cost.usd` is null while the cost is unknown: never report it as $0. Tell the person the outcome and give them the run\'s `console_url`.',
  '',
  '### 5. Raise a cap or approve a call',
  '',
  ...capRecipe(commands),
];

/** SKILL.md: the template, its slots filled from the commands. */
export function skillText(commands) {
  return [
    '---',
    'name: agentrun-cli',
    'description: Deploy an existing local Claude Code, Codex, Pi, OpenCode, Goose, Cursor or Antigravity agent into AgentRun Console with its instructions, settings, skills and supported tools. Connect or deploy to AgentRun Cloud or a self-hosted destination through the same CLI. Also create agents, start runs and inspect results. Use when asked to deploy, connect, run or manage agents from the terminal.',
    '---',
    '<!-- Generated by scripts/generate-clients.mjs from the server\'s OpenAPI document and its skill template. Do not edit: run node scripts/generate-clients.mjs. -->',
    '',
    '# AgentRun CLI',
    '',
    '`agentrun` drives an AgentRun server (the open platform\'s server for agents) through its API. It is the command `npm install -g @parcha/agentrun` puts on the PATH; without it, write `npx @parcha/agentrun` in its place. Each command prints the server\'s JSON answer on stdout, one line when piped, and an error\'s JSON on stderr. `agentrun help` lists the commands, `agentrun GROUP COMMAND --help` gives one\'s flags, and [references/commands.md](references/commands.md) has every command with its flags and route. ' +
    'A list command (`agentrun agents list`, `agentrun runs list` and the others with `--cursor`) prints one page, with the `next_cursor` to pass as `--cursor` for the next; `--all` reads every page and prints them as one list, its `next_cursor` null.',
    '',
    '## Choose the onboarding path',
    '',
    'For general setup, establish whether the user wants a new agent or to deploy a local Claude Code, Codex, Pi, OpenCode, Goose, Cursor or Antigravity setup. A website or console handoff already names that intent and may name the destination, project or connected agent: keep that scope and ask only for missing choices. Reuse the named instance and read its matching `/skills/agentrun-serve/SKILL.md`; do not start a replacement. A new agent starts from a suitable template or custom definition after clarifying its job, inputs and expected result. Deployment copies the selected agent settings, instructions and complete skill assets into managed execution on the destination. Application code and Git history remain in a separate Git-provider repository connection. A live native connection instead runs on the source machine; history import is separate. Inspect configured destination access before asking for a model key. Finish deployment with its confirmed console agent link; run a task only when requested.',
    '',
    '## The server and the token',
    '',
    'The first of these that is set wins:',
    '',
    '1. `--base-url URL` (the API, ending `/v2`), else `AGENTRUN_BASE_URL`, with the token in `AGENTRUN_API_KEY`.',
    '2. The config file `$XDG_CONFIG_HOME/agentrun/config.json` (else `~/.config/agentrun/config.json`), written by `agentrun login`, which checks the token first. The CLI refuses the file if anyone else can read it.',
    '3. The server started on this machine with `npx @parcha/agentrun`, whose data directory (`~/.agentrun`, or `--data DIR`) says where it listens and holds its token: nothing to set.',
    '',
    'The token goes on stdin, never on the command line:',
    '',
    '```sh',
    'agentrun login --base-url "$AGENTRUN_BASE_URL" < token.txt',
    '```',
    '',
    'Never print, echo or log the token, and never pass it as an argument; the CLI never prints it. `agentrun logout` removes the config file. Keys and other secrets are set in the console, signed in: the token can\'t write one, so no command does (`agentrun tool-keys list` names the keys and fields, and whether each is set, never a value).',
    '',
    '## Deploy an existing local agent',
    '',
    'The same commands serve the setup skill and a dashboard handoff. Run them on the computer that holds the configured agent. Use `--to cloud` for AgentRun Cloud, or `--to https://YOUR-CONSOLE` for a self-hosted destination. The CLI checks the destination\'s source-deployment capability before reading or uploading the setup; a Cloud address does not imply that the workspace supports it. If unsupported, explain the capability refusal and stop; do not replace the requested destination with a local server or create an incomplete agent package.',
    '',
    '1. Use the project and harness the person or handoff selected. `npx @parcha/agentrun native discover --project /absolute/project` lists configured Claude Code, Codex, Pi, OpenCode, Goose, Cursor and Antigravity setups and supported named agent/profile selectors without a model call. Select the actual local agent, even when it has no schedule. Show the discovered choices when the person has not selected one; do not choose every agent or scan unrelated projects.',
    '2. Authenticate to the selected destination with `agentrun login --to cloud` or its self-hosted address. The person completes sign-in; credentials never go into the chat. When the console handoff names a workspace, include `--workspace WORKSPACE_ID` on every connect/deploy command. This checks the signed-in workspace; a mismatch requires signing in to that workspace, never overriding authority or silently selecting another. Install this skill in the project when requested using `agentrun skill install --dir .agents/skills`, `.claude/skills` or `.pi/skills`; a named harness flag (`--claude`, `--codex`, `--pi`, `--opencode`, `--goose`, `--cursor` or `--antigravity`) installs it in that harness\'s supported user skill directory.',
    '3. Preview the agent setup with `agentrun connect /absolute/project --from codex --to cloud --dry-run`. Use the discovered source runtime (`claude-code`, `codex`, `pi`, `opencode`, `goose`, `cursor` or `antigravity`), and add `--source-agent NAME` for a named Claude/OpenCode agent (including a discovered OpenCode name such as `review/security`) or `--profile NAME` for a Codex profile. The result names the destination, setup scope, snapshot and file/skill/tool counts. The selected folder provides configuration context: application files and Git history are not uploaded. AgentRun Cloud preconfigures its supported model gateway; do not ask for provider keys for that route. Import preserves the selected native harness and exact model. Compatible Claude Code, Codex, Pi, OpenCode and Goose configurations can use that gateway when the exact model is available. Cursor and Antigravity require a separately billed native provider account connected once in Settings → Connections, with explicit authorization for each imported agent. Explain this before upload or requesting credentials; never switch the harness or model to avoid the requirement without the person’s explicit choice. Discovery support does not establish destination readiness: Goose, Cursor and Antigravity need owner installation on that server, and every harness needs its exact model and independent destination authentication. On a self-hosted destination, its owner uses `agentrun harness install HARNESS` with that server’s data directory and restarts it as its harness guide directs; installing on the source computer does not prepare a remote server. For that self-hosted path, Antigravity also requires its recipe enabled on server and runner, a successful harness-check for the same data directory and exact recipe/tree, and the owner’s key saved in Settings → Harness keys. That check makes model calls with a securely supplied environment key; saved server keys are not used by the check, and an environment key alone does not authorize server runs. Cursor instead uses the destination’s CURSOR_API_KEY. On Cloud, retain the draft and report missing destination installation. If it advertises `source_deployment.harness_accounts: 1`, use the selected personal or admin-managed team Settings → Connections scope to connect a write-only provider account once, then explicitly authorize selected imported agents. Reuse existing authorized accounts without key re-entry; no automatic grants, defaults or personal-to-team fallback. Agent Model, harness & compute shows account status and the exact-scope management link, never a per-agent key form. Enter secrets only in the account form, never chat. Native model usage is billed by the provider; AgentRun bills its own services. Save makes no model call. Antigravity Verify provider access is a separate explicitly approved paid check using a selected authorized agent’s exact model; reuse only the same account generation, installed harness and model. Reconcile uncertain writes or checks by metadata instead of resending keys or repeating paid checks. Explicit disconnect revokes affected grants and stops old-generation users, but does not promise physical erasure from encrypted records or backups; never choose it for the person. Without this capability report the prerequisite, not a per-agent key prompt, operator-key fallback or copied source login. A `native_version` blocker requires a verified capture adapter, not an unrequested source upgrade or downgrade. Preserve the chosen harness and model. Required unsupported settings, extensions, tools or skill assets are blockers; do not silently omit them, weaken permissions or rewrite the original setup to pass. ' +
    'The `skill_selections` output names each skill and its canonical source directory with a full stable ID. If the person explicitly chooses to omit a skill, pass `--exclude-skill ID`; repeat for each selected omission. The whole skill and its assets are omitted, while same-name skills from other sources remain. Use `--exclude-tool NAME` or `--exclude-native CATEGORY` only for integrations the person chose to omit. `--exclude-native subagents` disables only imported Codex subagent delegation, preserving all selected skills and local configuration; the destination must advertise support. Show the returned `exclusions`, including each omitted skill source and ID. Preserve the reviewed flags on every recapture; never exclude blockers automatically.',
    '4. For an authorized deployment, run `agentrun deploy /absolute/project --from codex --to cloud --yes` with the same selection. It connects, copies the supported agent settings and skills, and moves that same agent into managed execution when its requirements are ready. Missing connections retain the uploaded setup as a draft of that agent. A separate `agentrun connect /absolute/project --from codex --to cloud --yes` stops after the connection and copy; running deploy afterward resumes its saved identity. If the handoff already names a connected console agent, use `agentrun deploy --connected AGENT_ID --to cloud --yes` to preserve it. If that agent has no uploaded snapshot yet, rerun the original `--from` command with the same local project, selector and destination so its private journal resumes the upload; `--connected` moves a setup already copied. Ask only for an original source selection that is missing. Do not enroll a second copy.',
    '5. Read the result. Only `status: deployed` with the confirmed snapshot establishes managed deployment; show its `console_url`. `connected`, a successful upload, or an empty blocker list alone is not deployment. Ask about optional GitHub access only when the task needs application code or the user requests it. In the draft’s regular Tools settings, choose the existing account, repository and ref, then review the resolved immutable commit; the grant reads only that repository’s contents and directories. Otherwise leave repository access unselected. Application checkout is not automatic, and application files and Git history are not part of this upload. Review repository access alongside the required MCP accounts. Destination repository/model/tool credentials are requirements, not copied source secrets. Open the returned setup_url in that draft’s regular Tools settings, resolve its missing-connection badges and choose Finish setup. The same agent becomes Ready after activation with its uploaded setup retained. Do not introduce a separate wizard, copied prompt or required return to the coding agent. Confirm the same agent’s source state is moved with no blockers and current_snapshot matching the selected snapshot. The CLI resume is an alternative when the person prefers to finish here; it is not another required step. Retries reuse the private journal and exact pending upload; keep that journal when a response is uncertain. A legacy whole-project upload requires an explicitly reviewed agent-only replacement, never an unnoticed replay. Later deploys copy source changes, while conflicting destination edits require review. No conversation history is imported and no source session is stopped. ' +
    'For an explicitly approved destination-only Codex subagent omission, preview `agentrun deploy --connected AGENT_ID --to cloud --exclude-native subagents --dry-run`, review its snapshot/revision and proposal, then repeat with `--yes` instead of `--dry-run`. This requires `destination_native_exclusions` support and preserves all uploaded files/skills, source MCP selections, repository choices and local settings without recapture. A lost save reply gets one readback and stops before Move; reconcile source status and obtain normal Finish confirmation, never blindly resend or create another agent. The returned `resume` deploys the already uploaded snapshot; its exclusion receipts describe that selection. `source_resume` captures the local source again with the reviewed workspace, selector and exclusion flags. A pending upload with different exclusions is preserved and refused before sending bytes; resolve it using its original reviewed selection before recapturing a changed one.',
    '',
    'Ordinary `agentrun deploy DIR` without `--from` deploys an AgentRun package. It is not a substitute for a local setup snapshot: a prompt-only package does not preserve the complete skill assets, effective settings and tool policy.',
    '',
    '## Connect a live source or import history',
    '',
    'First clarify whether the user wants a live connection, historical import, or both; then establish the source machine, destination instance and selected project/agent/profile. Do not infer history import or learning consent from a connection request. Read the target server\'s matching `/skills/agentrun-serve/SKILL.md` for the complete flow.',
    '',
    'On the machine with the existing Claude Code or Codex setup, use `npx @parcha/agentrun native discover --project /absolute/project` to inspect supported project defaults, named Claude agents and Codex profiles without a model call. Then run `npx @parcha/agentrun native connect --project /absolute/project --runtime claude-code` (or `codex`), adding `--agent NAME` or `--profile NAME` for a discovered selector. The local server uses `--data DIR`; `--url http://127.0.0.1:PORT` selects its loopback address. For another machine, use the existing Python connector\'s `remote` command from the same reviewed build, with the matching `agentrun-serve remote-bridge` runtime. The released observation-only connector is not a remote execution worker. Pair using the console\'s one-use code entered into the secure CLI prompt; never send a broad server token or put the code in a command argument. Source configuration and sign-in stay on that machine. For completed project history, preview with the matching Python connector’s `remote history-preview --project /absolute/project --runtime claude-code` (or `codex`). Select History only or Both when creating the owner’s code; the source must also explicitly pass `--history-only` or `--history` to `remote connect`. History-only starts no worker or learning and needs no native sign-in. History flags reject named-agent/profile selectors because native logs cannot attribute sessions to them reliably. Re-import the approved target with `remote import-history --state-dir /private/connector`; duplicates are skipped. Historical records never become live jobs or automatic learning. Local-store imports still use the separate maintenance-window flow in the server skill.',
    '',
    'For an authorized live connection, open the connected agent, verify its native sign-in, and turn Self-improving On only when requested to use the existing checked learning pipeline. Native projects keep their original instructions, tools, hooks, permissions and login. AgentRun adds the owner\'s corrections (corrections.md) to the run\'s context without rewriting those files. Native dollar caps, interactive approvals, learned workflows and attachment to an already-running desktop conversation are unavailable; never bypass native permissions to make a run work. Off supplies and creates no AgentRun learning on subsequent runs. The end-of-run step makes additional model calls using native sign-in.',
    '',
    'For the remote development build, install the Python connector from `./connector` in the same reviewed checkout after building its Node runtime (Python 3.12+ and Node 24.22.3+). A checkout build does not put `agentrun-serve` on PATH: pass `--bridge /absolute/path/to/checkout/packages/serve/dist/native/remote-worker-bridge.js` to discovery and connection. The Python connector and Node management CLI share the name `agentrun`; verify the executable, or use `python -m agentrun_cli` inside the installed connector environment. Keep its source worker online for live jobs. Inspect the corrections in Learning Dojo, then verify a fresh run uses them; imported history never supplies that learning automatically.',
    '',
    ...RECIPES(commands),
    '',
    ...(commands.some((entry) => entry.command.join(' ') === 'wrapped')
      ? ['A year of the person\'s own coding-agent work (tokens, cost, models, harnesses, when they work) is `agentrun wrapped --year 2025`: numbers and names only, read from the session files on the machine the server runs on, and answered only by a server on loopback with no public URL (any other is 403). The console shows it at `#/wrapped`.', '']
      : []),
    '## Exit codes',
    '',
    '- 0: done; for `runs wait` and `runs start --wait`, the run completed.',
    '- 1: the server refused (its error JSON on stderr); for a wait, the run failed or was cancelled, or `--timeout` passed.',
    '- 2: bad usage, nothing sent: a bad flag or argument, or a base URL that is not http or https or has a query, a fragment, a user or a password.',
    '- 3: the server cannot be reached.',
    '- 4: no token, the token was refused, or the config file, the local server\'s record or its token file was refused (open to others, or not what it should hold).',
    '- 5: the server does not offer the command here: a 501, `unsupported_here`, its error saying why (a capability this server has off, say).',
    '- 8: the run waits on a person: a question, its spend cap, a stopped turn, or a paused workflow. stderr says what to run next.',
    '',
    '## From a program',
    'Two clients call the same API from code, with the same server and token. `@parcha/agentrun-client` is the TypeScript one, `new AgentRun({ baseUrl, apiKey })`; `npm install @parcha/agentrun-client` installs it. `parcha-agentrun` (python/) is the Python one, `AgentRun(base_url=..., api_key=...)` from the `agentrun` module; `pip install parcha-agentrun` installs it. Both default to `AGENTRUN_BASE_URL` and `AGENTRUN_API_KEY` and read no config file. Each command is a method, grouped the same way: `agentrun runs start` is `client.runs.start`, and `client.runs.wait` and `client.runs.follow` do what `--wait` and `--follow` do.',
    '',
    '## Commands',
    // The index of commands is references/commands.md's alone: listed here too, it grew SKILL.md with every route.
    'Every command, by group with its flags and route, is in [references/commands.md](references/commands.md); `agentrun api METHOD PATH [--body JSON|@FILE|-]` calls any route, PATH under the base URL.',
    '',
  ].join('\n');
}

const cell = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
// The wildcard media type `*/*` in code: bare, its asterisks are Markdown emphasis and vanish.
const wildcard = (text) => text.replace(/(^|[\s,(])\*\/\*(?=$|[\s,;)])/g, '$1`*/*`');

/** references/commands.md: one entry per command, its usage, summary, flags and route. */
export function referenceText(commands) {
  const lines = [
    '# agentrun commands',
    '',
    '<!-- Generated by scripts/generate-clients.mjs from the server\'s OpenAPI document. Do not edit: run node scripts/generate-clients.mjs. -->',
    '',
    'Every command of the agentrun CLI, by group. Arguments in capitals are positional; every command also takes `--base-url URL`, `--data DIR` and `--help`. A body field with one value (a string, number or boolean) is a flag of its own, and `--body` gives the whole body. A positional argument is refused when it is or holds a `.` or `..` path segment; a file\'s PATH keeps its slashes, and no segment of it may be empty.',
  ];
  let group;
  for (const entry of commands) {
    if (entry.command[0] !== group) lines.push('', `## ${(group = entry.command[0])}`);
    lines.push('', `### \`${usage(entry)}\``, '', `${cell(entry.summary)}.`.replace(/\.\.$/, '.'), '', `Route: ${entry.route ? [entry.route].flat().map((route) => `\`${route}\``).join(', ') : 'none, it runs on this machine'}.${entry.raw ? ' It prints the answer\'s bytes as they are.' : ''}${entry.multiSegment?.length ? ` ${entry.multiSegment.map((name) => name.toUpperCase()).join(', ')} keeps its slashes.` : ''}`);
    if (entry.flags.length) {
      lines.push('');
      for (const f of entry.flags) lines.push(`- \`${f.name}${f.value ? ` ${f.value}` : ''}\` (${wildcard(f.type)}${f.required ? ', required' : ''}${f.own ? ', this CLI\'s own' : ''})${cell(f.description) ? `: ${wildcard(cell(f.description))}` : ''}`);
    }
    if (entry.bodyFill) lines.push('', `Built from flags alone, the body also has: ${Object.entries(entry.bodyFill).map(([name, value]) => `\`${name}\` \`${JSON.stringify(value)}\``).join(', ')}.`);
  }
  lines.push('');
  return lines.join('\n');
}

const BUILT_IN = [{ command: ['help'], flags: [] }, { command: ['api'], flags: [{ name: '--body' }] }];

/** The commands and flags SKILL.md names, in its shell blocks and its inline code, that the CLI does not have. */
export function recipeProblems(commands, text) {
  const known = [...commands, ...BUILT_IN];
  const snippets = [...text.matchAll(/^```sh\n([\s\S]*?)^```$/gm), ...text.matchAll(/`(agentrun [^`]+)`/g)].map((match) => match[1]);
  const problems = new Set();
  for (const snippet of snippets) {
    for (const call of snippet.matchAll(/(?:^|[\s;|&(])agentrun((?: +[^\s|;&)#]+)*)/gm)) {
      const tokens = call[1].trim().split(/ +/).filter(Boolean);
      const words = [];
      for (const token of tokens) if (/^[a-z][a-z-]*$/.test(token) && words.length < 2) words.push(token); else break;
      if (!words.length) continue;
      const name = `agentrun ${words.join(' ')}`;
      const group = known.filter((entry) => entry.command[0] === words[0]);
      const entry = group.find((e) => e.command.length === 1 || e.command[1] === words[1]);
      if (!group.length || (!entry && words.length > 1)) {
        problems.add(`the skill names ${name}, a command the CLI does not have`);
        continue;
      }
      const flags = new Set([...GLOBAL.map((flag) => `--${flag}`), ...(entry?.flags ?? []).map((f) => f.name)]);
      for (const token of tokens) {
        const flag = token.split('=')[0];
        if (flag.startsWith('--') && !flags.has(flag)) problems.add(`the skill gives ${name} ${flag}, a flag it does not have`);
      }
    }
  }
  return [...problems];
}
