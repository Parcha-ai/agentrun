import { ApiError, invalid } from "./errors.js";
import type { Answer, Question } from "./questions.js";
import type { RunMoment } from "./run-view.js";

function refuse(field: string, reason: string): never {
  throw invalid([{ field, reason, message: "Send a valid answer to the pending questions." }]);
}

const picks = (a: Answer) => a.picked ?? [];
const words = (a: Answer) => [a.text, a.note].filter((s): s is string => !!s?.trim());
export const answerWords = (answers: Answer[]) =>
  [...answers].sort((a, b) => a.question - b.question).flatMap(words).join("\n");

/** Structural checks only. An accepted key still answers after the wait is over. */
export function readAnswers(body: Record<string, unknown>, max: number): Answer[] | undefined {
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
      if (!["question", "picked", "text", "note"].includes(key))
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
  if (!answers.some(a => picks(a).length || words(a).length)) refuse("answers", "missing");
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
  }
  return run.questions;
}

const inOrder = (answers: Answer[]) => [...answers].sort((a, b) => a.question - b.question);

/** All a person put in answers that came after their question was answered (`if_answered`), picks too: no label is looked
 *  up then, so the host's message check is shown each. */
export const lateWords = (answers: Answer[]) => inOrder(answers).flatMap(a => [...picks(a), ...words(a)]).join("\n");

// Each field occupies a quoted string on one line. Escape line separators and direction controls too.
const quote = (text: string) => JSON.stringify(text).replace(/[\p{Zl}\p{Zp}\p{Cf}\p{Cc}]/gu,
  c => c.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

/** One answer's lines: what was picked, the text and the note. */
const answerLines = (a: Answer, labels: readonly string[]) => [
  ...(labels.length ? ["Picked: " + labels.map(quote).join(", ")] : []),
  ...(a.text?.trim() ? ["Text: " + quote(a.text)] : []),
  ...(a.note?.trim() ? ["Note: " + quote(a.note)] : []),
];

/** Answers that came after their question was answered, whose wording may be gone: each by its number alone, its picks as
 *  sent (never checked as options). */
export function lateAnswerText(answers: Answer[]): string {
  for (const [i, a] of answers.entries()) if (a.question < 0) refuse(`answers[${i}].question`, "not_an_option");
  return inOrder(answers).filter(a => picks(a).length || words(a).length)
    .flatMap(a => [`Question ${a.question + 1}:`, ...answerLines(a, picks(a))]).join("\n");
}

export function answerText(questions: Question[], answers: Answer[]): string {
  const byPlace = new Map(answers.map(a => [a.question, a]));
  const lines = ["The person answered the agent's questions:"];
  for (const [i, q] of questions.entries()) {
    lines.push(`Question ${i + 1}: ${quote(q.question)}`);
    const a = byPlace.get(i);
    if (!a || (!picks(a).length && !words(a).length)) {
      lines.push("not answered");
      continue;
    }
    lines.push(...answerLines(a, picks(a).map(label => q.options!.find(o => o.label === label)!.label)));
  }
  return lines.join("\n");
}
