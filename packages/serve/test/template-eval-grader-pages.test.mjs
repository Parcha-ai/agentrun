// What an llm grader sees of the pages a run fetched, once its input is past the cap (template-eval.ts graderInput). The
// pages are the sources a grader checks the run's claims against, so the input keeps their text before it trims any
// other result: a long bash log or a tool's output gives way first.
//
// A news case (11-29) fetched one story's whole page, about 700 characters of news, and wrote a story from it. Its
// grader's input was past the cap: its final files took three quarters of it, and every call's result was cut to one
// shared length in the quarter left, the page's text with them. The grader saw the page's first sentence, read the rest
// as unseen, and failed a faithful story three times in three. The run below is that shape, synthetic: files that pass
// the cap, one fetched page, and enough long results that the shared length falls below the page's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GRADER_PROMPT_MAX, graderInput } from "../dist/template-eval.js";

const GRADER = { type: "llm", rubric: "Pass only if every fact in the story is on the page the run fetched." };
const URL = "https://news.example/2026/11/23/rail-link-one-million";
const SENTENCES = [
  "The airport rail link carried its one millionth rider on Sunday, 11 weeks after the line opened on September 7.",
  "Trains run every 10 minutes from 5 a.m. to midnight, and the trip from the central station takes 18 minutes.",
  "The transit authority had forecast the milestone for late January, and says weekday ridership is 14 percent over plan.",
  "A second platform at the airport station opens in March, which the authority says will allow trains every 6 minutes.",
];
const TEXT = `<article>\n<h1>Rail link passes one million riders</h1>\n<p class="byline">News staff · <time datetime="2026-11-23T05:30:00Z">2026-11-23T05:30:00Z</time></p>\n<p>${SENTENCES.join("</p>\n<p>")}</p>\n<p class="related">More on the rail link: fares, timetables and the station map.</p>\n</article>`;
const PAGE = { ok: true, url: URL, status: 200, title: "Rail link passes one million riders | News", text: TEXT, chars: TEXT.length, links: ["https://news.example/"], via: "direct" };
const call = (tool, args, result) => ({ tool, name: tool, arguments: args, status: "success", result });
const LOGS = 80;
const LOG = (i) => `LOG-${i}-HEAD ${"build step ok; ".repeat(400)} LOG-${i}-TAIL`;

function run() {
  const calls = [
    call("web_fetch", { url: URL }, JSON.stringify(PAGE)),
    ...Array.from({ length: LOGS }, (_, i) => call("bash", { command: `npm run render -- --part ${i}` }, LOG(i))),
    call("write", { path: "story.md", content: SENTENCES[0] }, "ok"),
  ];
  const finalFiles = Array.from({ length: 20 }, (_, i) => ({ name: `film/scene-${i}.html`, bytes: 12_000, text: `<section>${"<p>frame</p>".repeat(1_000)}</section>` }));
  return { answer: SENTENCES[0], calls, mcpCalls: [], files: finalFiles.map((file) => file.name), finalFiles };
}

test("the run's calls pass the cap: the input is cut", () => {
  const whole = run().calls.reduce((sum, one) => sum + JSON.stringify(one.arguments).length + one.result.length, 0);
  assert.ok(TEXT.length > 600 && TEXT.length < 800, `the page's text is ${TEXT.length} characters`);
  assert.ok(whole > GRADER_PROMPT_MAX, `the calls are ${whole} characters`);
  const text = graderInput(GRADER, "Write a story from the page", run());
  assert.ok(text.length <= GRADER_PROMPT_MAX, `${text.length} characters`);
  assert.match(text, /<cuts>/);
});

test("past the cap, a grader sees the whole text of the page the run fetched, and every long log is still cut", () => {
  const text = graderInput(GRADER, "Write a story from the page", run());
  const calls = text.slice(text.indexOf("<tool-calls untrusted>"));
  for (const sentence of SENTENCES) assert.ok(calls.includes(sentence), `the page shows: ${sentence}`);
  // A long result other than a page keeps its head and tail, its middle cut and marked.
  assert.match(calls, /\n2\. bash \{"command":"npm run render -- --part 0"\} -> success: LOG-0-HEAD [^\n]* \[\.\.\. \d+ characters cut \.\.\.\] [^\n]* LOG-0-TAIL\n/);
  assert.match(text, new RegExp(`<tool-calls>: [^\\n]*${LOGS} results cut or left out\\.`));
});

test("pages that pass the room with every other result cut to nothing are cut last, each keeping its head and tail, and counted", () => {
  const page = (i) => ({ ok: true, url: `https://news.example/story-${i}`, status: 200, title: `Story ${i}`, text: `PAGE-${i}-HEAD ${"the council met and voted. ".repeat(120)} PAGE-${i}-TAIL`, links: [], via: "direct" });
  const calls = [
    ...[1, 2, 3].map((i) => call("web_fetch", { url: `https://news.example/story-${i}` }, JSON.stringify(page(i)))),
    ...Array.from({ length: 5 }, (_, i) => call("bash", { command: `npm run render -- --part ${i}` }, LOG(i))),
  ];
  const text = graderInput(GRADER, "Write a story from the pages", { answer: "done", calls, mcpCalls: [], files: [] }, 6_000);
  assert.ok(text.length <= 6_000, `${text.length} characters`);
  assert.match(text, /\(Cut to keep this prompt under its cap: each long result keeps its head and tail, its middle cut where marked; a web_fetch keeps its url and title, and its page text's head and tail, cut only once every other result is cut to nothing\.\)/);
  for (const i of [1, 2, 3]) assert.match(text, new RegExp(`\\n${i}\\. web_fetch [^\\n]*"url":"https://news\\.example/story-${i}","status":200,"title":"Story ${i}","text":"PAGE-${i}-HEAD [^\\n]* \\[\\.\\.\\. \\d+ characters cut \\.\\.\\.\\] [^\\n]* PAGE-${i}-TAIL"`), `page ${i}`);
  // Every other result is its marker alone.
  for (let i = 0; i < 5; i++) assert.match(text, new RegExp(`\\n${i + 4}\\. bash [^\\n]* -> success:  \\[\\.\\.\\. \\d+ characters cut \\.\\.\\.\\] \\n`), `log ${i}`);
  assert.match(text, /<tool-calls>: 8 results cut or left out\./);
});
