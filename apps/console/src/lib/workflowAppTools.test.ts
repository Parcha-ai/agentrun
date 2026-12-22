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
