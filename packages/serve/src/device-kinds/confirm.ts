// A yes, given after the phone's own lock knew somebody: a face, a finger or the phone's code. No proof of who it was, and no approval.
import { type DeviceKindSpec, isTime, unknownField } from "./kind.js";

const FIELDS = ["yes", "at"] as const;

export const confirm: DeviceKindSpec = {
  tool: "confirm: a yes to exactly what your question says, given after their phone checked its own lock: `questions: [{question, wants: \"confirm\"}]` and no options. "
    + "When your instructions tell you to have the person confirm something, ask with this. Put into the question all they say yes to. It covers that alone, isn't proof of who they are and approves no tool call: one that waits for approval still waits. "
    + "If they say no or answer in words, don't take the step.",
  whole: true,
  mark: "yes",
  given: {
    type: "object", additionalProperties: false, required: [...FIELDS],
    properties: { yes: { const: true }, at: { type: "string", format: "date-time" } },
    description: "For `confirm`: the person said yes in an app at `at`, after the device's own lock let them. The server can't see that check: it takes the word of the caller who answers.",
  },
  check: (given) => {
    const unknown = unknownField(given, FIELDS);
    if (unknown) return unknown;
    const missing = FIELDS.find((field) => given[field] === undefined);
    if (missing) return { field: missing, reason: "missing" };
    if (given.yes !== true) return { field: "yes", reason: "wrong_type" };
    return isTime(given.at) ? undefined : { field: "at", reason: "wrong_type" };
  },
  line: ({ at }) => `they confirmed in the app at ${at}`,
  otherwise: "Not confirmed: this answer came without the confirmation you asked for, whatever its words say. Don't take the step on it, even if it says yes. "
    + "If they want it done, ask once more with wants confirm. If that is answered like this too, they may have no way to confirm there: say that the step waits for a confirmed yes, and don't take it.",
};
