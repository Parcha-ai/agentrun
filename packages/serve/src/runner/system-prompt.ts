// A run's system prompt, in the one order every harness's spec lays it (adapter-run-spec.ts, cli-run-spec.ts): the
// optional operator section, the environment line, the checkout's note, the revision's instructions with its skills, the run's web tools where it has
// any (webSection: on every harness, the one place a run is told the built-in web_search and web_fetch are the ones to use),
// the browser's section where the session has the browser and its harness renders none of its own (pi renders pi-browser's
// section itself, from the same text: browserSection), # Running code where it has either (CODE_STAYS), the output schema it answers in
// (answer-json.ts outputContract), what it learned (learning.ts learnedBlock). # Learned comes
// after the contract, so its owner's corrections are the last of the run's own words and are read as covering the whole
// answer, not as overruled by the contract's "end with the json block".
import { outputContract } from "../answer-json.js";
import { learnedBlock } from "../learning.js";

/** What a run's system prompt is made of. `learned` is set for a run that learns (its section, undefined when its owner
 *  corrected nothing yet); a run that does not learn gets no # Learned. */
export interface SystemParts {
  operatorSystem?: string | undefined;
  environment: string;
  note?: string | undefined;
  instructions: string;
  /** The built-in web tools on for the run (monid-run.ts builtInWebOn), as the harness hands them; none, no # Web. */
  web?: readonly string[] | undefined;
  /** Set when the session has the browser's tools. `section`: its prompt text (pi-browser's browserSection, as its
   *  extension renders it on pi), for a harness that renders no extension section of its own; undefined on pi, which
   *  renders it once itself. */
  browser?: { section: string | undefined } | undefined;
  /** Set when the run reaches the web by a way `web` and `browser` don't name: the harness's own search (native on its
   *  plane), which no # Web section names. It still gets # Running code. */
  reachesWeb?: boolean | undefined;
  outputSchema?: unknown;
  /** The run went on with another version of its agent (run-launch.ts conversationOf): what came before was under other words. */
  changed?: boolean | undefined;
  learned?: { section: string | undefined } | undefined;
}

/** The # Web section for a run with the built-in `web` tools on: they are the platform's own, and the ones to use for every
 *  search and public page read, so a third party's search or page read granted beside them (an MCP server's, say) is not
 *  picked in their place; a page behind a sign-in stays the browser's. With the browser (`browser`), web_fetch is for a
 *  page's text and the browser for how it looks or behaves, as the browser's own section says. Names only the tools on;
 *  undefined when neither is. */
export function webSection(web: readonly string[], browser = false): string | undefined {
  const search = web.includes("web_search");
  const fetch = web.includes("web_fetch");
  if (!search && !fetch) return undefined;
  const what = search && fetch ? "web_search and web_fetch are this platform's own web tools" : search ? "web_search is this platform's own web search" : "web_fetch is this platform's own web page reader";
  const use = [search && "web_search for every web search", fetch && "web_fetch to read a public page"].filter(Boolean).join(" and ");
  const other = search && fetch ? "searches the web or reads a public page" : search ? "searches the web" : "reads a public page";
  // A tool granted for data web_search does not return (dataforseo's serp/google-organic: a place's rankings) stays the
  // one for that data; MONID_WEB does not list it, so it is offered beside web_search.
  const data = search ? " A tool you were given for data web_search does not return, such as a search engine's rankings for a place, is still the one to use for that data." : "";
  const session = !fetch ? "" : browser
    ? " web_fetch reads a page's text and keeps no session: use the browser when the page's look, layout, images or behavior matter, or when it needs a sign-in or an earlier page."
    : " web_fetch keeps no session: a page behind a sign-in, or one that needs an earlier page, goes through the browser where you have one.";
  return `# Web\n${what}, built for agents. Use ${use}, not another tool that ${other}.${data}${session}`;
}

/** For a run that can reach the web (its built-in web tools, the browser, or the harness's own search): the code it writes
 *  runs only in its own tools.
 *  A model with no way to run a language here once opened an online compiler and pasted the run's code into it. */
export const CODE_STAYS =
  "# Running code\nRun code only with this run's own tools. Never paste the run's code or data into a website, online compiler or code runner to run it there. If no tool here runs the language you need, say so instead.";

/** For a run whose agent was changed between two of its turns. */
export const AGENT_CHANGED =
  "# Your agent was changed\nYour instructions or tools were changed since this conversation began. What stands here now holds, also where an earlier turn says otherwise, and a tool named earlier may be gone. Your task, your folder and your wakes are still there: read your notes in your folder before you go on.";

/** The run's system prompt, one entry per section, in order (see the file's head). */
export const systemPrompt = (parts: SystemParts): string[] =>
  [parts.operatorSystem, parts.environment, parts.note, parts.instructions, parts.changed && AGENT_CHANGED, parts.web && webSection(parts.web, parts.browser !== undefined), parts.browser?.section && `# Browser\n${parts.browser.section}`, (parts.web?.length || parts.browser || parts.reachesWeb) && CODE_STAYS, outputContract(parts.outputSchema), parts.learned && learnedBlock(parts.learned.section)].filter((line): line is string => Boolean(line));
