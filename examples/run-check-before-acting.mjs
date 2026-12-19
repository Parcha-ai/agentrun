import { runWorkflow } from '../packages/dsl/dist/index.js';
import { isMain } from '../scripts/is-main.mjs';
import { workflow } from './check-before-acting.mjs';
import { scenarios, createScriptedAdapters } from './check-before-acting-fixtures.mjs';

export const help = `Check an invoice before posting it: the check-before-acting AgentRun workflow.

  node examples/run-check-before-acting.mjs [${Object.keys(scenarios).join('|')}]

No argument: every scenario. Scripted readings and a fake ledger: no model, no network, nothing posted anywhere.
--help: show this help.

Build the AgentRun source first. Prints each scenario's readings, the check's verdict and what reached the ledger.
Exit codes: 0 every scenario ended as expected (or the one chosen posted), 2 the one chosen stopped for review, 1 failed.`;

export async function main(args) {
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0; }
  const chosen = args.filter(arg => !arg.startsWith('-'));
  if (chosen.length > 1 || (chosen[0] && !scenarios[chosen[0]])) throw new Error('Name one scenario, or none. Use --help.');
  let status = 0;
  for (const name of chosen.length ? chosen : Object.keys(scenarios)) {
    const { deps, calls, ledger } = createScriptedAdapters(name);
    const result = await runWorkflow(workflow, scenarios[name].input, deps);
    console.log(JSON.stringify({
      scenario: name, mode: 'scripted readings, fake ledger', status: result.status,
      reads: calls.filter(call => call.kind === 'read').map(call => `${call.label} (${call.tier})`),
      check: result.state.check.summary,
      posted: ledger.length,
      ...(result.status === 'complete' ? { output: result.output } : { escalation: result.escalation.summary }),
    }, null, 2));
    if (result.status !== scenarios[name].expect.status) throw new Error(`Unexpected scripted outcome for ${name}.`);
    if (chosen.length && result.status === 'escalated') status = 2;
  }
  return status;
}

if (isMain(import.meta)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
