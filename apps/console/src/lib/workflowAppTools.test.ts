import { expect, it } from "vitest";
import type { ToolSettings } from "./v2";
import { allowAppTool, type Replaced } from "./workflowAppTools";

const SEND = "mcp:mail/SEND_EMAIL";

// The agent's Tools step edits the same settings, so what a switch puts back may never have been saved.
it.each([
  ["ask", "deny"],
  ["deny", "ask"],
] as const)("switched on and off again, a tool keeps the %s the person has not saved yet, and then the %s they change it to", (first, then) => {
  const replaced: Replaced = new Map();
  const flip = (settings: ToolSettings, allowed: boolean) => allowAppTool(settings, SEND, allowed, null, replaced);
  const held = (permission: "ask" | "deny"): ToolSettings => ({ web_search: { permission: "deny" }, [SEND]: { permission } });
  const on = flip(held(first), true);
  expect(on[SEND]).toEqual({ permission: "allow" });
  expect(flip(on, false)).toEqual(held(first));
  const again = flip(held(then), true);
  expect(again[SEND]).toEqual({ permission: "allow" });
  expect(flip(again, false)).toEqual(held(then));
});

it("switched back, a tool keeps the pin its setting was given meanwhile", () => {
  const replaced: Replaced = new Map();
  const pin = { to: "team@ours.example" };
  allowAppTool({ [SEND]: { permission: "deny" } }, SEND, true, null, replaced);
  expect(allowAppTool({ [SEND]: { permission: "allow", pin } }, SEND, false, null, replaced)).toEqual({ [SEND]: { permission: "deny", pin } });
  replaced.set(SEND, undefined);
  expect(allowAppTool({ [SEND]: { permission: "allow", pin } }, SEND, false, null, replaced)).toEqual({ [SEND]: { pin } });
});
