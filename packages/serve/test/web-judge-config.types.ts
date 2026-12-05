// Typechecked with the serve package (tsconfig.test.json), never run: the web package's JudgeConfig and FetchAsk refuse
// the combinations that mean nothing. Each @ts-expect-error line must fail to typecheck; one that passes fails the check.
import type { FetchOptions, JudgeConfig, WebConfig, WebDecider } from "@parcha/agentrun-web";

declare const decider: WebDecider;
const order: WebConfig["order"] = { search: [], fetch: [] };

export const ranked: JudgeConfig = { decider };
export const trimmed: JudgeConfig = { decider, rank: { trim: { keepWhole: 2, chars: 300, pick: "best" } } };
export const dropped: JudgeConfig = { decider, drop: true };
export const guarded: WebConfig = { order, judge: { decider, pageGuard: true, find: { chunks: 5 } } };

// @ts-expect-error a trim is written only under ranking: it cannot sit beside drop
export const trimAndDrop: JudgeConfig = { decider, drop: true, rank: { trim: { keepWhole: 2, chars: 300, pick: "best" } } };
// @ts-expect-error a trim names all three of keepWhole, chars and pick
export const halfTrim: JudgeConfig = { decider, rank: { trim: { keepWhole: 2, chars: 300 } } };
// @ts-expect-error the page guard asks the decider, so a judge without one cannot be written
export const guardAlone: JudgeConfig = { pageGuard: true };
// @ts-expect-error the page guard is the judge's, not the web's
export const flatGuard: WebConfig = { order, pageGuard: true };
// @ts-expect-error a policy is no longer a WebConfig field
export const flatPolicy: WebConfig = { order, policy: "rerank+label" };

export const part: FetchOptions = { part: { offset: 100, maxChars: 500 } };
export const find: FetchOptions = { find: "the registration number", fallback: { maxChars: 500 } };
export const plain: FetchOptions = {};
// @ts-expect-error a fetch asks for a part or finds, never both
export const both: FetchOptions = { part: { offset: 100 }, find: "the registration number" };
// @ts-expect-error the objective is { find }
export const objective: FetchOptions = { objective: "the registration number" };
// @ts-expect-error lookingFor is gone
export const lookingFor: FetchOptions = { lookingFor: "the registration number" };
// @ts-expect-error a fetch takes no task
export const task: FetchOptions = { task: "the registration number" };
// @ts-expect-error an offset is a part's
export const flatOffset: FetchOptions = { offset: 100 };
