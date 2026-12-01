#!/usr/bin/env node
// The mutants of the host-isolation oracles, judged again from a positive control's own trace (run.mjs --control):
//   node test/host-isolation/mutants.mjs <harness> --out <dir>
// For each oracle, the control is judged with that oracle's check removed: every oracle the control's plants reached
// must then see nothing it saw before, so a suite with that check gone would pass the control, and the control's own
// assertion (engine.mjs: "oracle <name> sees the positive control's plants") is what kills the mutant. A mutant no
// assertion kills, an oracle the control never reached, is listed as surviving. The plants' own mutant (no plants at
// all) is a run: HOST_ISO_MUTANT=no-plants run.mjs <harness> --control, which must fail. Prints the table; exit status 1
// when a mutant survives.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMain } from "../../../../scripts/is-main.mjs";
import { judge, ORACLES } from "./oracles.mjs";
import { readTrace } from "./trace.mjs";

export function mutantTable(harness, out, blindTo = []) {
  const inputs = JSON.parse(readFileSync(join(out, `${harness}.control.inputs.json`), "utf8"));
  const trace = readTrace(inputs.trace);
  const whole = judge({ ...inputs, trace });
  return ORACLES.map((oracle) => {
    const mutant = judge({ ...inputs, trace }, [oracle]);
    const before = whole[oracle].length;
    const after = mutant[oracle].length;
    const verdict = blindTo.includes(oracle) ? "not applicable (the control declares this oracle blind)" : before > 0 && after === 0 ? "killed" : "survives";
    return { harness, mutant: `${oracle} check removed`, controlFindings: before, withMutant: after, verdict };
  });
}

if (isMain(import.meta)) {
  const argv = process.argv.slice(2);
  const harness = argv.find((a) => !a.startsWith("--"));
  const out = argv[argv.indexOf("--out") + 1];
  const rows = mutantTable(harness, out);
  for (const r of rows) console.log(`${r.harness}\t${r.mutant}\tcontrol findings ${r.controlFindings}\twith the mutant ${r.withMutant}\t${r.verdict}`);
  process.exitCode = rows.some((r) => r.verdict === "survives") ? 1 : 0;
}
