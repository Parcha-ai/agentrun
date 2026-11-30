// A run's system prompt, in the one order every harness's spec lays it (adapter-run-spec.ts, cli-run-spec.ts): the
// environment line, the checkout's note, the revision's instructions with its skills, the output schema it answers in
// (answer-json.ts outputContract), what it learned (learning.ts learnedBlock), then the effort guidance. # Learned comes
// after the contract, so its owner's corrections are the last of the run's own words and are read as covering the whole
// answer, not as overruled by the contract's "end with the json block".
import { outputContract } from "../answer-json.js";
import { learnedBlock } from "../learning.js";

/** What a run's system prompt is made of. `learned` is set for a run that learns (its section, undefined when its owner
 *  corrected nothing yet); a run that does not learn gets no # Learned. */
export interface SystemParts {
  environment: string;
  note?: string | undefined;
  instructions: string;
  outputSchema?: unknown;
  learned?: { section: string | undefined } | undefined;
  guidance?: string | undefined;
}

/** The run's system prompt, one entry per section, in order (see the file's head). */
export const systemPrompt = (parts: SystemParts): string[] =>
  [parts.environment, parts.note, parts.instructions, outputContract(parts.outputSchema), parts.learned && learnedBlock(parts.learned.section), parts.guidance].filter((line): line is string => Boolean(line));
