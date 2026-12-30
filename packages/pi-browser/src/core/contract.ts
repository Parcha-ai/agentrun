import type { DriverMark } from "./custody.js";
import { SCREENSHOT_MAX_EDGE_PX, type PictureLimit, type PictureRule } from "./images.js";
import { MAX_WAIT_S, SCROLL_TO } from "./moves.js";

export type JsonSchema = { readonly [key: string]: unknown };

/** `read` changes nothing a rerun could double; `effect` may act on a site; `custody` opens or closes a paid session. */
export type EffectClass = "read" | "effect" | "custody";

export type ToolContract = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly effect: EffectClass;
  /** After a crash a `safe` call reruns with the same arguments; an `unsafe` one is reported interrupted, never rerun. */
  readonly replay: "safe" | "unsafe";
  /** One sequential call makes its whole round sequential. */
  readonly executionMode: "sequential" | "parallel";
  readonly evidence: "none" | "receipt" | "image" | "files" | "urls";
  readonly listedWhen: "always" | "downloads" | "upload" | "handoff";
};

const actionSchema = (op: string, extra: Record<string, Record<string, unknown>> = {}) => ({
  type: "object",
  properties: {
    op: { const: op, description: `Action operation. Use "op": "${op}"; never use a "kind" field.` },
    id: { type: "string", description: 'Bracketed ID copied from the latest snapshot, as a string. Use "id"; never use "ref".' },
    ...extra,
  },
  required: ["op", "id", ...Object.keys(extra).filter((key) => key !== "delay")],
  additionalProperties: false,
});

const object = (properties: Record<string, unknown>, required: string[] = []): JsonSchema =>
  ({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) });

const snapshot: ToolContract = {
  name: "snapshot",
  label: "Browser: snapshot",
  description: "Capture the active page's accessibility tree and hydrate its displayed IDs for subsequent run actions. Every call replaces the active page's ID map. On an agent's browser computer a frame another site runs in its own process is not in the tree: the snapshot names each frame it left out.",
  parameters: object({ includeIframes: { type: "boolean", default: true } }),
  effect: "read", replay: "safe", executionMode: "sequential", evidence: "none", listedWhen: "always",
};

/** What the browser keeps, as `run`'s description tells the model when it picks between the browser and web_fetch:
 *  cookies across pages always, its agent's saved sign-ins only on a plane that has them (a local Chrome keeps none). */
export const BROWSER_KEEPS = Object.freeze({
  cookies: "It keeps cookies across pages: use it for a page that depends on an earlier one, or one that sets cookies.",
  signIns: "This browser opens with this agent's saved browser profile: a site the agent was signed in to there opens signed in here, and only here (web_fetch reads every page signed out). Use it for anything behind a sign-in, or a page that depends on an earlier one.",
});

/** The prompt section's line for a browser that opens with its agent's saved profile: said once, before the tools, so the
 *  model knows of it when it picks between the browser and web_fetch (a description alone was not enough). It promises no
 *  sign-in: on an agent's first run the profile is new and holds none (sign-ins-store.ts makes it), so the claim is
 *  conditional, and the steer away from web_fetch holds either way. A sign-in page means this session has none, never
 *  that none is saved: a vault restore that fails starts the session signed out and leaves the saved sign-in as it was. */
export const SIGNED_IN_LINE =
  "This browser opens with this agent's saved browser profile, so a site the agent was signed in to there opens signed in here. For a page that needs you signed in, use the browser (run, snapshot, browser_read), not web_fetch: web_fetch reads every page signed out. If the browser shows a sign-in page, this session has no sign-in for that site.";

const runDescription = (signIns: boolean): string =>
  `Browse and automate websites in the persistent browser. ${signIns ? BROWSER_KEEPS.signIns : BROWSER_KEEPS.cookies} ` +
  'Navigate with JavaScript such as await page.goto("https://example.com"), or with a goto action; there is no separate navigate or start tool. Execute either a JavaScript workflow against the Stagehand Playwright facade or a batch of actions using IDs from the latest snapshot. Code is the body of an async function with page, context and browser in scope: `return` the value you want back. Provide exactly one of code or actions. An agent\'s browser computer (Browserbase, Kernel or Local Chrome) takes actions only: code is refused there. Each action must use "op" (never "kind") and "id" (never "ref"), but goto, which takes a "url". Copy the bracketed snapshot ID as a string. Examples: {"actions":[{"op":"goto","url":"https://example.com"}]}, {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}.';

/** `run` for a driver that takes actions only. It stands on its own: a harness that is given the browser as host tools
 *  never reads the prompt section. */
const actionsRunDescription = (signIns: boolean): string =>
  `Browse and automate websites in the persistent browser. ${signIns ? BROWSER_KEEPS.signIns : BROWSER_KEEPS.cookies} ` +
  'Open a page with a goto action: {"actions":[{"op":"goto","url":"https://example.com"}]}; there is no separate navigate or start tool. ' +
  "A call is a list of actions, run in order. " +
  `click, hover, fill, type, press and select act on an element: each takes "id", the latest snapshot's bracketed ID, copied as a string. ` +
  "goto, wait, back and a scroll with no \"id\" need no snapshot. " +
  'scroll moves "to" down or up (about one screen), top, or bottom (the bottom as it is now), and says where it ended and whether the page grew; add an "id" to scroll the panel that holds that element. ' +
  "browser_read already reads the whole loaded page, so scroll only for content that loads late or for a screenshot. " +
  `wait pauses for "seconds", at most ${MAX_WAIT_S} in all in one call. ` +
  "back returns to the previous page in this tab. After goto or back, take a new snapshot before you act by ID. " +
  'Each action uses "op" (never "kind") and "id" (never "ref"). ' +
  'Examples: {"actions":[{"op":"click","id":"1-42"}]}, {"actions":[{"op":"fill","id":"2-14","value":"Miami"}]}, {"actions":[{"op":"select","id":"3-9","values":"Lowest price"}]}, {"actions":[{"op":"scroll","to":"down"}]}, {"actions":[{"op":"wait","seconds":5}]}, {"actions":[{"op":"back"}]}.';

const opOf = (op: string) => ({ const: op, description: `Action operation. Use "op": "${op}"; never use a "kind" field.` });

/** The actions every driver takes. */
const RUN_ACTIONS = [
  {
    type: "object",
    properties: {
      op: opOf("goto"),
      url: { type: "string", description: "The http or https URL to open in the active page (or about:blank)." },
    },
    required: ["op", "url"],
    additionalProperties: false,
  },
  actionSchema("click"),
  actionSchema("hover"),
  actionSchema("fill", { value: { type: "string" } }),
  actionSchema("type", { text: { type: "string" }, delay: { type: "number", minimum: 0 } }),
  actionSchema("press", { key: { type: "string" } }),
  actionSchema("select", { values: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }] } }),
];

/** The ones a driver that takes actions only takes beside them. */
const MOVE_ACTIONS = [
  {
    type: "object",
    properties: {
      op: opOf("scroll"),
      to: { type: "string", enum: [...SCROLL_TO], description: "down or up: about one screen. top or bottom: the end as it is now." },
      id: { type: "string", description: "Optional bracketed ID from the latest snapshot: scrolls the panel that holds that element. Leave it out to scroll the page." },
    },
    required: ["op", "to"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: { op: opOf("wait"), seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_S, description: `How long to wait. One call waits at most ${MAX_WAIT_S} seconds in all.` } },
    required: ["op", "seconds"],
    additionalProperties: false,
  },
  { type: "object", properties: { op: opOf("back") }, required: ["op"], additionalProperties: false },
];

const run: ToolContract = {
  name: "run",
  label: "Browser: run",
  description: runDescription(false),
  // No top-level oneOf for "exactly one of code or actions": AI-SDK-based clients reject it, so the tool enforces it.
  parameters: object({
    code: { type: "string", minLength: 1 },
    actions: {
      type: "array",
      description: 'Snapshot actions with the exact fields "op" and "id" (goto: "op" and "url"). Do not use "kind" or "ref".',
      items: {
        oneOf: RUN_ACTIONS,
      },
      minItems: 1,
    },
  }),
  effect: "effect", replay: "unsafe", executionMode: "sequential", evidence: "none", listedWhen: "always",
};

/** `run` for a driver that takes actions only: no code in its schema or its words, and scroll, wait and back beside the rest. */
const actionsRun = (signIns: boolean): ToolContract => ({
  ...run,
  description: actionsRunDescription(signIns),
  parameters: object({
    actions: {
      type: "array",
      description: 'The actions, run in order. One on an element takes the exact fields "op" and "id". Do not use "kind" or "ref".',
      items: { oneOf: [...RUN_ACTIONS, ...MOVE_ACTIONS] },
      minItems: 1,
    },
  }, ["actions"]),
});

/** save_as's words, as the screenshot tool keeps them (tools.ts savePlanOf). */
const saveAs = (most: string) => `Save the capture into your files as this file: a path relative to the workspace, folders separated by a forward slash, ending .png, .jpg or .jpeg (shots/home.png). Without save_as nothing is saved to your files. A .png name captures a PNG; a .png name with type jpeg, or a .jpg name with type png, is refused. A full page captured as several tiles is saved as one numbered file per tile, from the top, in the same folder (shots/home-1.png, shots/home-2.png, ...); a single capture is saved under the name itself. A saved file is held to the ${most} but not to the size limit of the image you are shown, so a .png name keeps its PNG. Missing folders are made and a file already there is replaced. The answer lists every file saved (saved: <path>), or says why one was not.`;

/** The most a picture may be, as the model reads it: "a page over ...", "held to the ...", "within ...". */
type Most = { readonly over: string; readonly held: string; readonly within: string };
const EDGE = `${SCREENSHOT_MAX_EDGE_PX.toLocaleString("en-US")} px`;
const LONG_EDGE: Most = { over: `${EDGE} on its long edge`, held: `${EDGE} long edge`, within: EDGE };
const mostOf = (limit: PictureLimit): Most => {
  const box = `${limit.maxWidthPx}x${limit.maxHeightPx} px`;
  return { over: box, held: box, within: box };
};

const screenshotFor = (most: Most): ToolContract => ({
  name: "screenshot",
  label: "Browser: screenshot",
  description: `Capture a screenshot of the active page. For size-constrained MCP clients, prefer a viewport JPEG: {"type":"jpeg","quality":40,"fullPage":false}. A full page over ${most.over} is captured as tiles from the top, each the page's full width and within ${most.within}, at most 16 (the answer says where a longer page was cut off); you are shown the first tile, and every tile is filed as evidence. Only with save_as is the capture (every tile) saved as a file in your files.`,
  parameters: object({
    fullPage: { type: "boolean", description: `Capture the whole page, not only the viewport. A page over ${most.over} is captured as tiles from the top (save_as saves one numbered file per tile).` },
    type: { type: "string", enum: ["png", "jpeg"] },
    quality: { type: "number", minimum: 0, maximum: 100 },
    ask: { type: "string", description: "What you want to know from this capture. It travels with the image, so a host can answer it from the pixels when your model cannot see them." },
    clip: { ...object({ x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } }, ["x", "y", "width", "height"]), description: "Capture only this region, in CSS pixels from the viewport's top-left corner (what the page shows now). Width and height 0 mean no clip: leave it out, or send zeros, to capture the whole viewport. A region that leaves the viewport is refused. Use one of clip, id or selector; an empty id or selector means none." },
    id: { type: "string", description: "Capture only this element: a bracketed ID from the latest snapshot, as a string. It is scrolled into view first. It must match one element." },
    selector: { type: "string", description: "Capture only the element this CSS selector matches (when there is no snapshot ID for it). It is scrolled into view first. It must match exactly one element." },
    save_as: { type: "string", description: saveAs(most.held) },
  }),
  effect: "read", replay: "safe", executionMode: "sequential", evidence: "image", listedWhen: "always",
});
const screenshot = screenshotFor(LONG_EDGE);

/** screenshot's contract under a host's rule on pictures. Refused, it stays listed and takes the same arguments, so a call
 *  that is made all the same is answered with the host's reason, not with an unknown tool or argument. */
const screenshotUnder = (pictures: PictureRule): ToolContract =>
  "refused" in pictures ? { ...screenshot, description: `Not available in this browser: every call is refused. ${pictures.refused} Read the page with browser_read or snapshot.` } : screenshotFor(mostOf(pictures));

const browserRead: ToolContract = {
  name: "browser_read",
  label: "Browser: read",
  description:
    "Read the CURRENT page of the browser as evidence and persist it under evidence/ with the page URL: " +
    "`what` = markdown (the whole page as markdown, the default for citing), text, html, url, or title. " +
    "This is the citable door for anything you saw in the browser: snapshot, screenshot and run return values are not evidence. Cite the returned URL. " +
    "A browser page URL in a receipt keeps its query names but shows every value replaced by a redaction marker, the word redacted in square brackets (the site chose where the browser went, and a value in it can be a credential); web_fetch keeps a query value that is in the URL you asked for.",
  parameters: object({ what: { type: "string", enum: ["markdown", "text", "html", "url", "title"], description: "Default markdown." } }),
  effect: "read", replay: "safe", executionMode: "sequential", evidence: "receipt", listedWhen: "always",
};

const browserRelease: ToolContract = {
  name: "browser_release",
  label: "Browser: release",
  description:
    "Release the browser session now. You do not need it to finish: the session is released when your work ends and after a stretch with no browser call. " +
    "Call it only to drop a session mid-task (to start the next browser call on a fresh session, or before a long stretch of work that needs no browser). " +
    "Your next browser call launches a fresh session (a new tab, no cookies from the old one), so finish a flow before releasing.",
  parameters: object({}),
  effect: "custody", replay: "safe", executionMode: "sequential", evidence: "none", listedWhen: "always",
};

const browserRelaunch: ToolContract = {
  name: "browser_relaunch",
  label: "Browser: relaunch",
  description:
    "Replace the browser session with a fresh one, after a site blocked it (403/429, a CAPTCHA wall, a bot-detection page, an empty page that should have content). The new session is Verified whenever the run's sessions are, and a relaunch never lowers that: `verified: true` asks for a Verified session where the run's sessions are not (a Verified browser carries a stronger identity and costs more). " +
    "Use `geolocation` to browse as a visitor from a given place: the proxy egresses from that country (ISO alpha-2), optionally a US state and a city, so geo-aware sites (storefront region, prices, payment methods, content availability) show what a local sees. " +
    "Page state is lost; navigate again with run.",
  parameters: object({
    verified: { type: "boolean", description: "true launches the new session as a Verified browser. false, or leaving it out, keeps the run's setting: a Verified run's sessions stay Verified." },
    geolocation: {
      type: "object",
      additionalProperties: false,
      description: "Proxy egress location for the new session. Omit to keep the run's default.",
      properties: {
        country: { type: "string", description: "ISO 3166-1 alpha-2 country code, e.g. GB, US, DE." },
        state: { type: "string", description: "US state abbreviation, United States only." },
        city: { type: "string", description: "City name, e.g. LONDON or SAO_PAULO." },
      },
      required: ["country"],
    },
  }),
  effect: "custody", replay: "safe", executionMode: "sequential", evidence: "none", listedWhen: "always",
};

const browserRequestHandoff: ToolContract = {
  name: "browser_request_handoff",
  label: "Browser: hand to a person",
  description:
    "Hand the browser to a person for a step only a human can do: a CAPTCHA you cannot pass, a sign-in that needs their device, a confirmation only they can give. " +
    "Say in instruction what they should do and in completion_condition what the page shows once it is done. The call waits until the person finishes, cancels or the request expires; while they have the browser, every other browser call fails with waiting_for_human. " +
    "The same request_id retries the same request. Afterwards take a snapshot and check the completion condition on the page before acting.",
  parameters: object({
    request_id: { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", description: "A UUID you choose for this request; the same one retries the same request." },
    instruction: { type: "string", minLength: 1, maxLength: 2000, description: "What the person should do, in plain words." },
    completion_condition: { type: "string", minLength: 1, maxLength: 1000, description: "What the page shows once the step is done, for you to verify afterwards." },
  }, ["request_id", "instruction", "completion_condition"]),
  effect: "custody", replay: "safe", executionMode: "sequential", evidence: "none", listedWhen: "handoff",
};

const browserDownloads: ToolContract = {
  name: "browser_downloads",
  label: "Browser: downloads",
  description:
    "Copy the files this browser session downloaded into the workspace under downloads/, with downloads/manifest.json listing each file's SHA-256. " +
    "Returns the files fetched now, those fetched before and those skipped with why, never their bytes; open a fetched file with read. A file the browser is still downloading is skipped as still downloading: call again to fetch it.",
  parameters: object({}),
  effect: "read", replay: "safe", executionMode: "sequential", evidence: "files", listedWhen: "downloads",
};

const browserUpload: ToolContract = {
  name: "browser_upload",
  label: "Browser: upload",
  description:
    "Choose one workspace file in a file input on the page, as a person picking it would; nothing is submitted. " +
    "Returns the file's name, size and SHA-256; submit the form with run afterwards.",
  parameters: object({
    path: { type: "string", minLength: 1, maxLength: 1000, description: "The file's path relative to the workspace, for example reports/q3.pdf." },
    selector: { type: "string", minLength: 1, maxLength: 500, description: "CSS selector of the <input type=\"file\">, for example input[type=file]." },
  }, ["path", "selector"]),
  effect: "effect", replay: "unsafe", executionMode: "sequential", evidence: "none", listedWhen: "upload",
};

/** Whether a host lists a browser tool: one that is always offered, or one whose capability the host has (a workspace to copy downloads
 *  into, files to upload from, a person to hand over to). */
export const listedFor = (contract: ToolContract, offers: { readonly downloads: boolean; readonly upload: boolean; readonly handoff: boolean }): boolean =>
  contract.listedWhen === "always" || (contract.listedWhen === "downloads" && offers.downloads) || (contract.listedWhen === "upload" && offers.upload) || (contract.listedWhen === "handoff" && offers.handoff);

export const BROWSER_TOOLS: readonly ToolContract[] = Object.freeze([snapshot, run, screenshot, browserRead, browserRelease, browserRelaunch, browserRequestHandoff, browserDownloads, browserUpload]);

/** The browser's contracts as a plane's model reads them: `run` says the plane keeps its agent's saved sign-ins where it
 *  has them (a host's kept profile, or a session vault), and only cookies where it has none. `driver` is the plane's driver
 *  factory: where it takes actions only (`actionsOnly`), `run` offers no code, and scroll, wait and back beside the rest.
 *  `pictures` is the host's rule on screenshots, which `screenshot`'s description says. */
export const browserToolsFor = (signIns: boolean, driver: DriverMark = {}, pictures?: PictureRule): readonly ToolContract[] => {
  if (!signIns && !driver.actionsOnly && !pictures) return BROWSER_TOOLS;
  const ownRun = driver.actionsOnly ? actionsRun(signIns) : { ...run, description: runDescription(signIns) };
  const ownScreenshot = pictures ? screenshotUnder(pictures) : screenshot;
  return Object.freeze(BROWSER_TOOLS.map((contract) => (contract === run ? ownRun : contract === screenshot ? ownScreenshot : contract)));
};

export const BROWSER_TOOL_NAMES = Object.freeze(BROWSER_TOOLS.map((tool) => tool.name));

/** Depends only on configuration, never live state, so every request renders the same text and keeps the prompt cache.
 *  `driver` is the plane's driver factory and `pictures` the host's rule on screenshots, as browserToolsFor takes them: where
 *  screenshots are refused, nothing here sends the model to take one. */
export function browserSection(policy: { readonly idleReleaseS: number }, offered: { readonly downloads?: boolean; readonly upload?: boolean; readonly signedIn?: boolean; readonly driver?: DriverMark; readonly pictures?: PictureRule } = {}): string {
  const refused = offered.pictures && "refused" in offered.pictures ? offered.pictures.refused : null;
  const idle = Math.round(policy.idleReleaseS);
  const actionsOnly = offered.driver?.actionsOnly === true;
  const download = offered.downloads
    ? " A file the page offers as a download: click its link, then call browser_downloads, which copies it into the workspace under downloads/ (listed in downloads/manifest.json); open it with read."
    : " A file the page offers as a download cannot be collected from the browser: take the link's URL from the page and fetch it with `web_fetch` when that tool is offered, or cite the page that links it.";
  return [
    "You control one remote browser:",
    ...(offered.signedIn ? [SIGNED_IN_LINE] : []),
    "- snapshot: the active page's accessibility tree, with bracketed element IDs for run actions.",
    actionsOnly
      ? `- run: a list of actions, run in order. goto opens a "url"; click, hover, fill, type, press and select take an element's "id"; scroll, wait (at most ${MAX_WAIT_S} seconds in all in one call) and back move this tab. Every action uses "op", never "kind" or "ref".`
      : "- run: snapshot actions by ID, or JavaScript against the Playwright-shaped page API. Pass exactly one of code or actions; every action uses \"op\" and \"id\" (a goto action \"op\" and \"url\"), never \"kind\" or \"ref\". An agent's browser computer takes actions only.",
    refused !== null
      ? `- screenshot: refused in this browser. ${refused}`
      : "- screenshot: the rendered page as an image, filed as evidence with its URL; with save_as, also saved in the workspace under the name you give.",
    "- browser_read: the current page's content, filed as evidence with its URL.",
    "- browser_relaunch: a fresh session, Verified or egressing from a given place.",
    "- browser_release: drop the session once you are done with it; it is released for you when your work ends.",
    ...(offered.downloads ? ["- browser_downloads: copy the files this session downloaded into the workspace, each with its SHA-256."] : []),
    ...(offered.upload ? ["- browser_upload: choose a workspace file in a file input on the page."] : []),
    "These are the tools' own names: where your harness lists them under a prefix (an MCP server's, say), each is the tool of that name after the prefix.",
    "",
    // What a model without this section did: read a page's text with web_fetch, called its design unverified and asked the
    // person for a screenshot. Said for every harness, since the choice and the steps are the same on each.
    refused !== null
      ? "Which to use: web_fetch, where you have it, reads a page's text. Use the browser when the page's behavior matters, or when it needs a sign-in or an earlier page. You read pages here and never see them: when a task turns on how a page looks, say that you could not see it."
      : "Which to use: web_fetch, where you have it, reads a page's text. Use the browser when the page's look, layout, images or behavior matter, or when it needs a sign-in or an earlier page. Never ask the user for a screenshot or a description of a page you can open yourself: open it here and look.",
    "",
    `To ${refused !== null ? "read" : "look at"} a page: open it with a run goto action ({"actions":[{"op":"goto","url":"https://example.com"}]}), snapshot it before acting on it, ${refused !== null ? "and read and extract its content with browser_read" : "read and extract its content with browser_read, and screenshot it to see how it looks"}. There is no navigate or extract tool: opening a page is a run action, and extracting is browser_read. Call browser_release when you are done.`,
    "",
    // A run asked for a full-page screenshot as a named file ended with the evidence image alone: save_as is what makes one.
    ...(refused !== null ? [] : ["To deliver an image as a file, call screenshot with save_as (\"save_as\":\"<name>.png\"); without save_as the image is kept only as evidence. A capture over the size limit (a tall full page, say) comes back smaller or in parts, so read the answer's saved: line and report what it actually saved.", ""]),
    ...(actionsOnly
      ? [
          "Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after a goto, a back or a stale ID. Put steps that need no new look in one run call. A click that opens a new tab moves you to it. Do not launch another browser.",
          "",
          `browser_read already reads the whole loaded page, so scroll only for content that loads late${refused !== null ? "" : " or for a screenshot"}. When the page is still working, wait a few seconds, then look again.` + download,
        ]
      : [
          "Snapshot IDs are valid only for the latest snapshot of the active page; snapshot again after navigation or a stale ID. Use snapshot actions for single clicks and fills, and one run code call for a multi-step workflow that returns only the values you need. Do not launch another browser; open more tabs with context.newPage() inside run code.",
          "",
          "The `run` page is Playwright-shaped, not Playwright. On this browser these throw: `page.waitForEvent(\"download\")`, `page.route`, `page.waitForResponse`, `context.newCDPSession`, and `page.on` for `pageerror`, `framenavigated` or `response`. Wait for what the page shows instead (`page.waitForSelector`, `page.waitForLoadState`, or poll `page.url()` or a locator's text in a short loop), read results from the page itself (a locator's text, then `browser_read` to cite it), and never intercept or rewrite requests." + download,
          "",
          // A page call made while a submit's navigation commits throws -32000 or hangs; a bounded wait and one retry avoid
          // it.
          "After a click that loads a new page, wait for the next page with a bounded wait before reading it (for example `await page.waitForSelector(\"#result\", { timeout: 1000 })`), and if a read made while the page was changing throws \"Inspected target navigated or closed\" or \"Cannot find context with specified id\", run that read once more: it is a read, so repeating it is safe.",
        ]),
    "",
    `Readers and actors: snapshot${refused !== null ? "" : ", screenshot"} and browser_read only read the page, and a read cut by an interruption runs again by itself. run acts on the site, so a run cut by an interruption is never repeated for you: you are told it was interrupted and on which page, and you check the page before acting again.`,
    "",
    `The browser is remote. It is launched on your first browser call and released when you call browser_release, after ${idle} seconds without a browser call, or when your work ends; the call after a release opens a fresh session with no cookies or page state.`,
    "",
    refused !== null
      ? "Evidence: browser_read is citable, filed with the page URL. Its answer's evidence: line names the file it was filed as: cite that file for what the page showed. snapshot and run return values are working views, not evidence."
      : "Evidence: browser_read and screenshot are citable, filed with the page URL. Each answer's evidence: line names the file it was filed as (a screenshot's image is filed beside it, under the same name with the image's extension), and a screenshot's saved: line names the image save_as saved. Cite that file for what the page showed or how it looks. snapshot and run return values are working views, not evidence.",
    "",
    `Never repeat a failing call unchanged: the third identical call that failed the same way is refused. Change the ${actionsOnly ? "actions" : "code"}, the IDs (snapshot again), the URL or the approach.`,
  ].join("\n");
}
