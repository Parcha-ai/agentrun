import { pageTools, type CustodyPort, type DriverFactory, type MoveAction, type PageAction, type PageDriver, type RunAction, type ToolCall } from "../../src/index.js";
import { cdpDriver, type CdpPageDriver } from "../../src/driver/cdp.js";
import type { RefAction } from "../../src/vendor/stagehand-facade/contract.js";
import { MOVE_ACTION_OPS, RUN_ACTION_OPS } from "./run-action-ops.mjs";

declare const port: CustodyPort<PageDriver>;
declare const call: ToolCall;
const tools = pageTools();

void tools.run({ code: "return document.title" }, port, call);
void tools.screenshot({ ask: "What is shown?", fullPage: true }, port, call);
// @ts-expect-error
void tools.run({ cod: "return document.title" }, port, call);
// @ts-expect-error
void tools.screenshot({ url: "https://example.test/" }, port, call);
// @ts-expect-error
void tools.browser_read({ what: "pdf" }, port, call);

// RunAction's actions by id and the vendored facade's RefAction each accept the other, so the driver-neutral type cannot
// drift from the facade (goto, which names no id, the Stagehand driver runs as the facade's own page.goto); the op list
// names RunAction's ops exactly, and run_actions.test.mjs holds the same list to the contract.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const facadeAgrees: Same<Exclude<RunAction, { op: "goto" }>, RefAction> = true;
const opsAgree: Same<(typeof RUN_ACTION_OPS)[number], RunAction["op"]> = true;
// scroll, wait and back are an actions-only driver's alone: PageAction has them, and RunAction, what any driver is sent, has not.
const movesAgree: Same<(typeof MOVE_ACTION_OPS)[number], MoveAction["op"]> = true;
const pageActions: Same<PageAction["op"], RunAction["op"] | MoveAction["op"]> = true;
// A host's own driver factory, a plain function with no mark, is still one.
const plain: DriverFactory<PageDriver> = async () => undefined as unknown as PageDriver;
// The raw-CDP driver's own run takes them, and its factory still goes wherever a page driver's does; any other driver's run does not.
const cdp: DriverFactory<PageDriver> = cdpDriver();
declare const cdpPage: CdpPageDriver;
declare const anyPage: PageDriver;
void cdpPage.run({ actions: [{ op: "goto", url: "https://example.test/" }, { op: "scroll", to: "down" }, { op: "wait", seconds: 5 }, { op: "back" }] });
// @ts-expect-error
void cdpPage.run({ actions: [{ op: "scroll", to: "left" }] });
// @ts-expect-error
void anyPage.run({ actions: [{ op: "back" }] });
void [facadeAgrees, opsAgree, movesAgree, pageActions, plain, cdp];

void tools.run({ actions: [{ op: "scroll", to: "down" }, { op: "scroll", to: "top", id: "3" }, { op: "wait", seconds: 5 }, { op: "back" }] }, port, call);
// @ts-expect-error
void tools.run({ actions: [{ op: "scroll", to: "left" }] }, port, call);

void tools.run({ actions: [{ op: "goto", url: "https://example.test/" }, { op: "click", id: "12" }, { op: "type", id: "7", text: "hello", delay: 20 }, { op: "select", id: "3", values: ["a", "b"] }] }, port, call);
// @ts-expect-error
void tools.run({ actions: [{ op: "goto", id: "12" }] }, port, call);
// @ts-expect-error
void tools.run({ actions: [{ op: "click", id: 42 }] }, port, call);
// @ts-expect-error
void tools.run({ actions: [{ op: "drag", id: "12" }] }, port, call);
// @ts-expect-error
void tools.run({ actions: [{ op: "fill", id: "12" }] }, port, call);
