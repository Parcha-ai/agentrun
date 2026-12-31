import { ApiError, invalid } from "./errors.js";
import { ANY_GIVEN_MAX, givenMax, IN_FILES, kindSpec } from "./device-kinds/index.js";
import { type Answer, ANSWERED, otherwiseOf, type Question, serverLine, wantedOf } from "./questions.js";
import type { RunMoment } from "./run-view.js";
import { visibleQuestionPlaces } from "./timeline/question-places.js";

function refuse(field: string, reason: string): never {
  throw invalid([{ field, reason, message: "Send a valid answer to the pending questions." }]);
}

const picks = (a: Answer) => a.picked ?? [];
const words = (a: Answer) => [a.text, a.note].filter((s): s is string => !!s?.trim());
export const answerWords = (answers: Answer[]) =>
  [...answers].sort((a, b) => a.question - b.question).flatMap(words).join("\n");

/** Structural checks only. An accepted key still answers after the wait is over. `device`: an answer may give something
 *  from the person's device; false, `given` is a field like any other unknown one. */
export function readAnswers(body: Record<string, unknown>, max: number, device = false): Answer[] | undefined {
  if (body.answers === undefined) return;
  if (body.content !== undefined) refuse("answers", "not_allowed");
  if (body.question_asked_at === undefined) refuse("question_asked_at", "missing");
  if (body.said !== undefined) refuse("said", "not_allowed");
  if (body.expect_mode !== undefined && body.expect_mode !== "answer") refuse("expect_mode", "not_allowed");
  if (!Array.isArray(body.answers)) refuse("answers", "wrong_type");
  const fields: string[] = [];
  for (const [i, item] of body.answers.entries()) {
    const path = `answers[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) refuse(path, "wrong_type");
    for (const key of Object.keys(item)) {
      if (!["question", "picked", "text", "note", ...(device ? ["given", "told"] : [])].includes(key))
        refuse(/^[a-zA-Z0-9_]{1,64}$/.test(key) ? `${path}.${key}` : path, "not_allowed");
    }
    if (item.question === undefined) refuse(path + ".question", "missing");
    if (!Number.isInteger(item.question)) refuse(path + ".question", "wrong_type");
    for (const key of ["text", "note"]) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== "string") refuse(path + "." + key, "wrong_type");
      fields.push(item[key]);
    }
    if (item.picked !== undefined && (!Array.isArray(item.picked) || item.picked.some((s: unknown) => typeof s !== "string")))
      refuse(path + ".picked", "wrong_type");
    if (item.told !== undefined && item.told !== IN_FILES) refuse(path + ".told", "not_an_option");
    if (item.given !== undefined) {
      const { given } = item;
      if (!given || typeof given !== "object" || Array.isArray(given)) refuse(path + ".given", "wrong_type");
      // What it must hold is its question's to say (validateAnswers): here only what every kind keeps to.
      if (JSON.stringify(given).length > ANY_GIVEN_MAX) refuse(path + ".given", "too_long");
      if (item.picked !== undefined) refuse(path + ".given", "not_allowed");
    }
  }
  const answers: Answer[] = body.answers;
  for (const [i, a] of answers.entries()) {
    if (new Set(picks(a)).size !== picks(a).length) refuse(`answers[${i}].picked`, "not_allowed");
  }
  for (const [i, a] of answers.entries()) {
    if (!picks(a).length && a.note?.trim()) refuse(`answers[${i}].note`, "not_allowed");
  }
  const seen = new Set<number>();
  for (const [i, a] of answers.entries()) {
    if (seen.has(a.question)) refuse(`answers[${i}].question`, "not_allowed");
    seen.add(a.question);
  }
  if (!answers.some(a => picks(a).length || words(a).length || a.given)) refuse("answers", "missing");
  if (fields.join("\n").length > max) refuse("answers", "too_long");
  return answers;
}

/** Check against this read's places and labels, including after the host has answered. */
export function validateAnswers(run: RunMoment, asked: unknown, answers: Answer[]): Question[] {
  if (!run.questionAskedAt || run.questionAskedAt !== asked || run.ambiguousQuestion || !run.awaitingAnswer || run.working || run.waitingApprovalId) {
    throw new ApiError("precondition_failed", "The question is no longer pending.", { details: { reason: "question_not_pending", question_asked_at: run.questionAskedAt ?? null } });
  }
  if (!run.questions) refuse("answers", "not_allowed");
  for (const [i, a] of answers.entries()) {
    const q = run.questions[a.question];
    const path = `answers[${i}].`;
    if (!q) refuse(path + "question", "not_an_option");
    const labels = picks(a);
    if (labels.some(label => !q.options?.some(o => o.label === label))) refuse(path + "picked", "not_an_option");
    if (!q.multiSelect && labels.length > 1) refuse(path + "picked", "not_allowed");
    if (labels.length && !q.multiSelect && a.text?.trim()) refuse(path + "text", "not_allowed");
    if (!a.given) continue;
    const wanted = wantedOf(q);
    if (!wanted) refuse(path + "given", "not_allowed");
    // Only from an app that showed the person where it may stay: one that doesn't know that shows a question in words.
    if (q.stays && a.told !== q.stays) refuse(path + "told", "missing");
    if (JSON.stringify(a.given).length > givenMax(wanted)) refuse(path + "given", "too_long");
    const wrong = kindSpec(wanted).check(a.given, q);
    if (wrong) refuse(path + "given" + (wrong.field && `.${wrong.field}`), wrong.reason);
  }
  return run.questions;
}

/** `answers` as they are kept: with the word on files only where the question said it. Beside another question an app may
 *  send it all the same, and it does not say there that the person read anything. */
export const toldWhereAsked = (questions: readonly Question[], answers: readonly Answer[]): Answer[] =>
  answers.map(({ told, ...one }) => (told !== undefined && questions[one.question]?.stays ? { ...one, told } : one));

// Each field occupies a quoted string on one line. Escape line separators and direction controls too.
const quote = (text: string) => JSON.stringify(text).replace(/[\p{Zl}\p{Zp}\p{Cf}\p{Cc}]/gu,
  c => c.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

/** The start of the one line that says what an answer gave: every other line that holds a person's words has them quoted
 *  after another start. */
const GIVEN = "Given: ";

/** What goes to the agent after a message in plain words that answers these questions: the same line as under an answer of
 *  theirs, and under it why a question went out in words, so that the agent can ask in a way that doesn't. */
export const plainOtherwise = (questions: readonly Question[] | undefined): string => {
  const reasons = new Map<string, Set<string>>();
  for (const q of questions ?? []) {
    const line = otherwiseOf(q), why = serverLine(q);
    if (!line) continue;
    const under = reasons.get(line) ?? new Set();
    reasons.set(line, why ? under.add(why) : under);
  }
  return [...reasons].map(([line, under]) => `\n\n${[line, ...under].join("\n")}`).join("");
};

export function answerText(questions: Question[], answers: Answer[]): string {
  const visible = new Set(visibleQuestionPlaces(questions));
  const byPlace = new Map(answers.filter(a => picks(a).length || words(a).length || a.given).map(a => [a.question, a]));
  // A client can answer the earlier plain copy. The next drawn copy it stands for is then not reported as unanswered.
  const answeredPlain = new Set<string>();
  let number = 0;
  const lines = [ANSWERED];
  for (const [i, q] of questions.entries()) {
    const a = byPlace.get(i);
    if (!visible.has(i)) {
      if (!a) continue;
      answeredPlain.add(q.question.trim());
    } else if (answeredPlain.delete(q.question.trim()) && !a) continue;
    lines.push(`Question ${++number}: ${quote(q.question)}`);
    const server = serverLine(q);
    if (server) lines.push(server);
    if (!a) {
      lines.push("not answered");
      continue;
    }
    const labels = picks(a).map(label => q.options!.find(o => o.label === label)!.label);
    if (labels.length) lines.push("Picked: " + labels.map(quote).join(", "));
    if (a.given) lines.push(GIVEN + kindSpec(wantedOf(q)!).line(a.given, q));
    if (a.text?.trim()) lines.push("Text: " + quote(a.text));
    if (a.note?.trim()) lines.push("Note: " + quote(a.note));
    const otherwise = a.given ? undefined : otherwiseOf(q);
    if (otherwise) lines.push(otherwise);
  }
  return lines.join("\n");
}
