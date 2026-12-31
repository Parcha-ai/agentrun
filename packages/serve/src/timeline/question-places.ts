import type { Question } from "../questions.js";

/** Keep the original places for answers. Only a plain question can yield to a later copy. */
export function visibleQuestionPlaces(questions: readonly Question[]): number[] {
  const later = new Set<string>();
  const places: number[] = [];
  for (let i = questions.length - 1; i >= 0; i--) {
    const q = questions[i]!;
    const text = q.question.trim();
    if (q.header || q.options?.length || q.wants || q.wants_told || !later.has(text)) places.push(i);
    later.add(text);
  }
  return places.reverse();
}
