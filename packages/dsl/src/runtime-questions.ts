import { isRecord } from "./record.js";
import { SYSTEM_ONE_LIMITS } from "./system-one.js";

/** The id a runtime question may take: a plain name, never `__proto__`. */
const QUESTION_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUESTION_KEYS = ["type", "instructions", "criteria"] as const;

/** Whether a property an `out` schema declares is a slot a runtime choice fills: exactly {"type": "string"}, with at most
 *  a description. Any other declared property is a question of its own and keeps its declared definition (a string with
 *  any other rule is no question, and the validator refuses it). */
export function isChoiceSlot(spec: unknown): boolean {
  return isRecord(spec) && spec.type === "string" && Object.keys(spec).every((key) => key === "type" || key === "description");
}

/** The root keywords of a `choicesFrom` judge's `out` schema that binding keeps: every other rule would be dropped from
 *  the schema the answers are checked against, so the validator refuses it. */
export const CHOICES_FROM_OUT_KEYWORDS: ReadonlySet<string> = new Set(["type", "properties", "required", "additionalProperties", "title", "description", "definitions"]);

/** The question schema properties a judge's `choicesFrom` value binds, for one invocation, or the problem that refuses
 *  it. `questions` maps each id to {type, instructions, criteria}: a choice ({option: description}, 2 to
 *  `SYSTEM_ONE_LIMITS.maxChoiceOptions` options), a boolean ({true, false} descriptions) or a score ([level descriptions],
 *  `minScoreLevels` to `maxScoreLevels` of them). When `declared` holds properties, the ids are exactly those: a slot
 *  (isChoiceSlot) takes a runtime choice, and any other declared property is kept as declared, its runtime entry unread.
 *  Every record built here has a null prototype; the caller never shares one between invocations. */
export function runtimeQuestionProperties(questions: unknown, declared: Record<string, unknown> | undefined): { ok: true; properties: Record<string, unknown> } | { ok: false; problem: string } {
  const refuse = (problem: string) => ({ ok: false as const, problem });
  if (!isRecord(questions)) return refuse("the question map is not an object");
  const ids = Object.keys(questions);
  if (!ids.length) return refuse("the question map is empty");
  const bad = ids.find((id) => !QUESTION_ID.test(id) || id === "__proto__");
  if (bad !== undefined) return refuse(`question id ${JSON.stringify(bad)} is not a plain name (a letter or "_", then letters, digits or "_"; never "__proto__")`);
  if (declared && Object.keys(declared).length) {
    const wanted = Object.keys(declared);
    if (ids.length !== wanted.length || wanted.some((id) => !Object.hasOwn(questions, id))) return refuse(`the question ids (${ids.join(", ")}) are not the ones out declares (${wanted.join(", ")})`);
  }
  const properties: Record<string, unknown> = Object.create(null);
  for (const id of ids) {
    const spec = declared && Object.hasOwn(declared, id) ? declared[id] : undefined;
    if (spec !== undefined && !isChoiceSlot(spec)) { properties[id] = spec; continue; }
    const q = questions[id];
    if (!isRecord(q) || Object.keys(q).length !== QUESTION_KEYS.length || !QUESTION_KEYS.every((key) => Object.hasOwn(q, key))) return refuse(`question "${id}" is not exactly {type, instructions, criteria}`);
    if (typeof q.instructions !== "string" || !q.instructions.trim()) return refuse(`question "${id}": instructions must be non-blank text`);
    const criteria = q.criteria;
    if (spec !== undefined && q.type !== "choice") return refuse(`question "${id}": out declares it a string, so it is a choice, not ${JSON.stringify(q.type)}`);
    if (q.type === "choice") {
      if (!isRecord(criteria)) return refuse(`question "${id}": a choice's criteria map each option to its description`);
      const options = Object.keys(criteria);
      if (options.length < 2 || options.length > SYSTEM_ONE_LIMITS.maxChoiceOptions) return refuse(`question "${id}": a choice takes 2 to ${SYSTEM_ONE_LIMITS.maxChoiceOptions} options (${options.length} given)`);
      if (options.some((option) => !option.trim() || typeof criteria[option] !== "string")) return refuse(`question "${id}": every option is a non-blank name with a text description`);
      const described: Record<string, string> = Object.create(null);
      for (const option of options) described[option] = criteria[option] as string;
      properties[id] = { type: "string", enum: options, description: q.instructions, criteria: described };
    } else if (q.type === "boolean") {
      if (!isRecord(criteria) || Object.keys(criteria).length !== 2 || !(["true", "false"] as const).every((key) => Object.hasOwn(criteria, key) && typeof criteria[key] === "string" && (criteria[key] as string).trim()))
        return refuse(`question "${id}": a boolean's criteria are exactly {true, false}, each a non-blank description`);
      const described: Record<string, string> = Object.create(null);
      described.true = criteria.true as string;
      described.false = criteria.false as string;
      properties[id] = { type: "boolean", description: q.instructions, criteria: described };
    } else if (q.type === "score") {
      if (!Array.isArray(criteria) || criteria.length < SYSTEM_ONE_LIMITS.minScoreLevels || criteria.length > SYSTEM_ONE_LIMITS.maxScoreLevels || criteria.some((level) => typeof level !== "string" || !level.trim()))
        return refuse(`question "${id}": a score's criteria are ${SYSTEM_ONE_LIMITS.minScoreLevels} to ${SYSTEM_ONE_LIMITS.maxScoreLevels} non-blank level descriptions, lowest first`);
      properties[id] = { type: "integer", description: q.instructions, criteria: [...criteria], minimum: 0, maximum: criteria.length - 1 };
    } else return refuse(`question "${id}": type ${JSON.stringify(q.type)} is not choice, boolean or score`);
  }
  return { ok: true, properties };
}
