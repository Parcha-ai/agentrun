import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { turnPause } from "@/fixtures/turnPause";
import { NeedsAnswer } from "./NeedsTile";
import { runFixture } from "@/fixtures";
import type { Client } from "@/lib/client";
import type { Run } from "@/lib/v2";

const f = runFixture("run.input_required.waiting.1");
const pending = { kind: "budget", cap_usd: 0.05, spent_usd: 0.04, needs_usd: 0.1024, suggested_cap_usd: 1, said: "Not sent.", at: "2026-11-04T20:08:05.127Z" };
const tile = (limit?: "turn") => renderToStaticMarkup(createElement(NeedsAnswer, { v2: {} as Client, run: { ...f.run, pending: { ...pending, ...(limit && turnPause) } } as Run, name: "scorer", mayAnswer: true, onAnswered: () => {} }));

describe("NeedsAnswer, a worker paused for spend", () => {
  it("offers the raise at the run's cap", () => {
    expect(tile()).toContain('aria-label="Raise the cap"');
  });

  it("offers none at what a turn may cost: the next message goes on", () => {
    expect(tile("turn")).toContain("Paused at the $0.05 this turn may cost");
    expect(tile("turn")).toContain("It waits for your next message.");
    expect(tile("turn")).not.toContain('aria-label="Raise the cap"');
  });
});
