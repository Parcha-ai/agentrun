import { ApiError, invalid } from "./errors.js";
import type { Answer, Question } from "./questions.js";
import type { RunMoment } from "./run-view.js";
import { ID } from "./validate.js";

function refuse(field: string, reason: string): never {
  throw invalid([{ field, reason, message: "Send a valid answer to the pending questions." }]);
}

const picks = (a: Answer) => a.picked ?? [];
const words = (a: Answer) => [a.text, a.note].filter((s): s is string => !!s?.trim());
/** The files `answers` give, in the order of their questions, which is their order among the message's files. */
export const givenFiles = (answers: Answer[]) => answers.flatMap((a, at) => (a.given ? [{ file: a.given.file, question: a.question, at }] : [])).sort((a, b) => a.question - b.question);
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
      if (!["question", "picked", "text", "note", ...(device ? ["given"] : [])].includes(key))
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
    if (item.given !== undefined) {
      const { given } = item;
      if (!given || typeof given !== "object" || Array.isArray(given)) refuse(path + ".given", "wrong_type");
      if (Object.keys(given).some(key => key !== "file")) refuse(path + ".given", "not_allowed");
      if (given.file === undefined) refuse(path + ".given.file", "missing");
      if (typeof given.file !== "string" || !ID.test(given.file)) refuse(path + ".given.file", "wrong_type");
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
  const files = givenFiles(answers);
  for (const [i, one] of files.entries()) {
    if (files.some((other, j) => j < i && other.file === one.file)) refuse(`answers[${one.at}].given.file`, "not_allowed");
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
    if (a.given && !q.wants) refuse(path + "given", "not_allowed");
  }
  return run.questions;
}

// Each field occupies a quoted string on one line. Escape line separators and direction controls too.
const quote = (text: string) => JSON.stringify(text).replace(/[\p{Zl}\p{Zp}\p{Cf}\p{Cc}]/gu,
  c => c.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

/** The start of the one line that says what an answer gave: every other line of ours that holds a person's words has them
 *  quoted after another start, so a share finds this one by it (run-export.ts). */
export const GIVEN = "Given: ";

/** `before`: how many other files the message brings, which its list of files names before those given here. */
export function answerText(questions: Question[], answers: Answer[], before = 0): string {
  const byPlace = new Map(answers.map(a => [a.question, a]));
  const files = givenFiles(answers);
  const lines = ["The person answered the agent's questions:"];
  for (const [i, q] of questions.entries()) {
    lines.push(`Question ${i + 1}: ${quote(q.question)}`);
    const a = byPlace.get(i);
    if (!a || (!picks(a).length && !words(a).length && !a.given)) {
      lines.push("not answered");
      continue;
    }
    const labels = picks(a).map(label => q.options!.find(o => o.label === label)!.label);
    if (labels.length) lines.push("Picked: " + labels.map(quote).join(", "));
    if (a.given) lines.push(`${GIVEN}a ${q.wants}, number ${before + files.findIndex(one => one.question === i) + 1} in the list of files below`);
    if (a.text?.trim()) lines.push("Text: " + quote(a.text));
    if (a.note?.trim()) lines.push("Note: " + quote(a.note));
  }
  return lines.join("\n");
}
