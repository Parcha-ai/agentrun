import { describe, expect, it } from "vitest";
import { when } from "./format";
import { missedWords } from "./wake";

const at = "2026-11-18T10:39:00Z";
const reason = "wakes_off";
const MAYBE = "Nobody can say whether the run heard this: the wake may have been missed.";
const couldNot = `It couldn't be woken at ${when(at)}`;

describe("a missed wake names whose news it held", () => {
  it.each([
    [["ada"], "ada"],
    [["ada", "bo"], "ada and bo"],
    [["ada", "bo", "cy"], "ada, bo and cy"],
    [["ada", "bo", "cy", "di", "ed"], "ada, bo and 3 more"],
  ])("%j", (workers, named) => {
    expect(missedWords({ at, reason, workers })).toBe(`${couldNot} with news of ${named}.`);
  });
  it("names the workers before the server's advice, given once", () => {
    const reason = "A worker has news, but this run could not be told. Open the worker, or send this run a message.";
    expect(missedWords({ at, reason, workers: ["fern", "moss"] }, "Write to it to go on."))
      .toBe(`${couldNot} with news of fern and moss. ${reason}`);
  });
  it("also where nobody knows whether the run heard it", () => {
    expect(missedWords({ at, reason: MAYBE, workers: ["ada"] })).toBe(`It may not have been woken at ${when(at)} with news of ada. ${MAYBE}`);
  });
  it("before what a person can do and a reason that is a sentence, each once", () => {
    expect(missedWords({ at, reason: "The run's plan is used up.", workers: ["ada"] }, "Write to it to go on."))
      .toBe(`${couldNot} with news of ada. Write to it to go on. The run's plan is used up.`);
  });
  it("and never a reason that is a bare code", () => {
    expect(missedWords({ at, reason, workers: ["ada"] }, "Write to it to go on.")).toBe(`${couldNot} with news of ada. Write to it to go on.`);
  });
  it.each([["no workers", {}], ["an empty list", { workers: [] }]])("says nothing of news with %s", (_, more) => {
    expect(missedWords({ at, reason, ...more })).toBe(`${couldNot}.`);
    expect(missedWords({ at, reason: MAYBE, ...more }, "Write to it to go on.")).toBe(`It may not have been woken at ${when(at)}. Write to it to go on. ${MAYBE}`);
  });
});
