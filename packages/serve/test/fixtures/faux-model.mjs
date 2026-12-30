// A faux model for the tests and the conformance scenarios: replies chosen from the conversation, no key, no network.
// The grader's request (learn/promote.ts GRADER_PROMPT) is answered with its verdict (fixtures/faux-grader.mjs).
import { graderAnswerOfContext } from "./faux-grader.mjs";
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
/** A user message that is only a `<system-reminder>` (the spend cap's wrap-up note): the server's words, which a model
 *  reads as an aside, never as the person's. The replies below count and quote the person's messages only. */
export const isReminder = (message) => message?.role === "user" && /^<system-reminder>[\s\S]*<\/system-reminder>$/.test(textOf(message).trim());
/** A user message's text as the person wrote it: the server's `<system-reminder>` notes the host adds to it (a spend cap's
 *  wrap-up, the computer's notes) taken out, as a model reads them apart from the person's words. */
export const personText = (message) => textOf(message).replace(/\s*<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
/** The person's messages: the user messages that are not a reminder. */
export const personOf = (context) => context.messages.filter((m) => m.role === "user" && !isReminder(m));

/** Resolves after `ms`, or as an aborted reply as soon as the turn is stopped. */
export const slow = (faux, ms, text) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(faux.message(text)), ms);
    faux.signal?.addEventListener("abort", () => (clearTimeout(timer), resolve(faux.message("", { stopReason: "aborted" }))), { once: true });
  });

/** Resolves once `file` exists. Once the turn is stopped (`signal`), it stops looking and never settles: the reply is
 *  the aborted one (reply's race), and no timer is left behind to keep a test's process alive after its server went. */
const untilExistsOr = async (file, signal) => {
  const { access } = await import("node:fs/promises");
  while (!(await access(file).then(() => true, () => false))) {
    if (signal?.aborted) return new Promise(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** The aborted reply, once the turn is stopped. */
const abortedOf = (faux) =>
  new Promise((resolve) => {
    if (faux.signal.aborted) return resolve(faux.message("", { stopReason: "aborted" }));
    faux.signal.addEventListener("abort", () => resolve(faux.message("", { stopReason: "aborted" })), { once: true });
  });

/** The key timeline-key-words.test.mjs holds, which the provider errors above echo. */
const CUT_KEY = `not-a-secret-${"cut-key-0123456789abcdef"}`;
/** A made-up body line of a key, 64 base64 characters with "+" at 31 and 55, which redact-plus-literals.test.mjs holds:
 *  an answer below prints it as code that builds it from string literals joined by "+". */
export const PLUS_KEY = ["Zq8VbN3xLmT6pR2wYk9HsD", "/", "q7Xk2Lr9", "+", "fJ8mWb3Nc", "/", "hP4sYd6Gv1EzQ", "+", "uKa0Rw7H"].join("");

export default function reply(context, faux) {
  const verdict = graderAnswerOfContext(context);
  if (verdict !== undefined) return faux.message(verdict);
  const answer = replyTo(context, faux);
  return faux.signal && answer instanceof Promise ? Promise.race([answer, abortedOf(faux)]) : answer;
}

/** The report a format node writes ("Write the card report"): a table, then its Flagged and Grand total lines. */
export const REPORT = "| Category | Count | Total |\n|---|---|---|\n| Office | 2 | 1663.10 |\n\nFlagged: Best Buy\nGrand total: $1663.10";

function replyTo(context, faux) {
  const untilExists = (file) => untilExistsOr(file, faux.signal);
  const users = personOf(context).map(textOf);
  // The run's first message as the person wrote it: a note the server puts in the same message, before their words (a
  // computer's reach) or after them (the spend cap's), is never part of the words a pattern below reads. The last message
  // keeps it (a reply that quotes the last text shows where the note went: cap-raise.test.mjs).
  const [first = "", last = ""] = [personText(personOf(context)[0]), users.at(-1)];
  const answered = context.messages.at(-1)?.role === "toolResult";
  // A workflow's model node: it delivers its record through `submit`, slowly when its input says so.
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  // Browses with the `browser` tool: a snapshot of the page, then (an agent) its text as the answer, or (a node) the record.
  const browse = first.includes("Browse the example page");
  // Files the page as evidence with browser_read, then delivers the record.
  const read = first.includes("Read the example page");
  // A model node that searches the web once for what follows "Search the web for " (up to its full stop), then submits.
  const nodeSearch = /Search the web for ([^.]+)\./.exec(first)?.[1];
  // "Use the learned workflow <name> on <question>.": the run's learned_workflow, then its answer as the tool said it.
  const learned = /Use the learned workflow (\S+) on (.+?)\.$/.exec(first);
  // "Reply with the learned workflow <name>'s output on <question>.": the run's learned_workflow, then its output as the
  // tool gave it, and nothing else (a caller that keeps the answer as the workflow wrote it).
  const verbatim = /Reply with the learned workflow (\S+)'s output on (.+?)\.$/.exec(first);
  if (verbatim && !context.messages.some((m) => m.role === "system" && m.toolsAdded?.some((tool) => tool.name === "submit")) && !context.tools?.some((tool) => tool.name === "submit")) {
    return results === 0 ? faux.message(faux.toolCall("learned_workflow", { name: verbatim[1], input: { question: verbatim[2] } }), { stopReason: "toolUse" }) : faux.message(textOf(context.messages.at(-1)));
  }
  if (learned && !context.messages.some((m) => m.role === "system" && m.toolsAdded?.some((tool) => tool.name === "submit")) && !context.tools?.some((tool) => tool.name === "submit")) {
    return results === 0 ? faux.message(faux.toolCall("learned_workflow", { name: learned[1], input: { question: learned[2] } }), { stopReason: "toolUse" }) : faux.message(`Ran: ${textOf(context.messages.at(-1))}`);
  }
  // A workflow's model node on pi-durable (its submit tool added by a system message), or in a session of its own (a
  // learned workflow's: the host runner, workflow/host-session.ts, its tools in the context).
  if (context.messages.some((m) => m.role === "system" && m.toolsAdded?.some((tool) => tool.name === "submit")) || context.tools?.some((tool) => tool.name === "submit")) {
    // A node that says whether anything it can reach holds a decision key (Jev's or Parallel's): this process's
    // environment (as its tools get it), the environment the kernel shows, the descriptor the server hands the keys on,
    // and a program it starts.
    // "..., once <file> exists." holds it until the test has made that file.
    const canary = JSON.stringify(context);
    // A node whose provider echoed the key it was sent (timeline-key-words.test.mjs holds that value as a key).
    if (canary.includes("Fail echoing a held key")) return faux.message("", { stopReason: "error", errorMessage: '401 {"message":"Key not-a-secret-echoed-key-0123 is not valid"}' });
    // A node whose record carries the key as a property NAME, nested too; and two names that redact to the same one.
    if (canary.includes("Submit the held key as a name")) {
      if (answered) return faux.message("Submitted.");
      return faux.message(faux.toolCall("submit", { note: "ok", n: 1, dict: { [CUT_KEY]: "found", nested: { [CUT_KEY]: "deep", kept: "yes" } } }), { stopReason: "toolUse" });
    }
    // A node whose record carries an all-digit held key as a number (final-answer-redact.test.mjs holds it as the model key).
    if (canary.includes("Submit the held number")) {
      if (answered) return faux.message("Submitted.");
      return faux.message(faux.toolCall("submit", { note: "ok", n: Number(["1234", "5678", "9012"].join("")), kept: 42 }), { stopReason: "toolUse" });
    }
    // A node whose record carries the key in a string field (final-answer-redact.test.mjs holds CUT_KEY as a key).
    if (canary.includes("Submit the held key")) {
      if (answered) return faux.message("Submitted.");
      return faux.message(faux.toolCall("submit", { note: `kept ${CUT_KEY} here`, n: 7 }), { stopReason: "toolUse" });
    }
    // A node that writes a report in a fixed format (a learned workflow's last node, as a skill's format asks it).
    if (canary.includes("Write the card report")) {
      if (answered) return faux.message("Submitted.");
      // In a session of its own, submit takes the DSL's envelope: the record under `value`.
      const params = [...context.messages.flatMap((m) => m.toolsAdded ?? []), ...(context.tools ?? [])].find((tool) => tool.name === "submit")?.parameters;
      const enveloped = Boolean(params?.properties?.value && Object.keys(params.properties).length === 1);
      return faux.message(faux.toolCall("submit", enveloped ? { value: { report: REPORT } } : { report: REPORT }), { stopReason: "toolUse" });
    }
    // A node whose model request a provider refused (401), in pi-ai's words.
    if (canary.includes("Fail with a refused key")) return faux.message("", { stopReason: "error", errorMessage: '401: {"message":"User not found","code":401}' });
    if (canary.includes("Report the canary")) {
      if (answered) return faux.message("Submitted.");
      const gate = /Report the canary once (\S+?) exists\./.exec(canary)?.[1];
      return (async () => {
        const [{ CANARY: JEV }, { CANARY: PARALLEL }, { readFile }, { spawnSync }] = await Promise.all([import("./faux-jev.mjs"), import("./faux-parallel.mjs"), import("node:fs/promises"), import("node:child_process")]);
        const holds = (text) => typeof text === "string" && (text.includes(JEV) || text.includes(PARALLEL));
        if (gate) await untilExists(gate);
        const environ = await readFile("/proc/self/environ", "utf8").catch(() => "");
        const sub = spawnSync("sh", ["-c", "env"], { encoding: "utf8" });
        // And a Node program, as a tool's effect would start one: whether its environment holds a key.
        const node = spawnSync(process.execPath, ["-e", `process.stdout.write(JSON.stringify({ leaked: Object.values(process.env).some((v) => v && (v.includes(${JSON.stringify(JEV)}) || v.includes(${JSON.stringify(PARALLEL)}))) }))`], { encoding: "utf8" });
        const nodeSaw = JSON.parse(node.stdout || "{}");
        // The env this process gives its tools (ToolHost.env, made by withSecrets from the secrets fd 3 handed over):
        // the module the run preloaded, so the same instance and the same secrets.
        const secrets = await import(new URL("../../dist/secrets.js", import.meta.url).href);
        const hostEnv = secrets.withSecrets(process.env);
        return faux.message(faux.toolCall("submit", {
          leaked: Object.values(process.env).some(holds) || holds(environ),
          key_set: process.env.TYPESAFE_API_KEY !== undefined || process.env.PARALLEL_API_KEY !== undefined,
          sub_leaked: holds(sub.stdout),
          node_leaked: nodeSaw.leaked !== false,
          host_env_leaked: ["TYPESAFE_API_KEY", "PARALLEL_API_KEY"].some((name) => holds(hostEnv[name]) || holds(secrets.secret(name))),
        }), { stopReason: "toolUse" });
      })();
    }
    if (nodeSearch && results === 0) return faux.message(faux.toolCall("web_search", { objective: nodeSearch, n: 2 }), { stopReason: "toolUse" });
    if (nodeSearch && results === 1) return faux.message(faux.toolCall("submit", { answer: 42 }), { stopReason: "toolUse" });
    if ((browse || read) && results === 0) return faux.message(faux.toolCall(read ? "browser_read" : "snapshot", {}), { stopReason: "toolUse" });
    if ((browse || read) && results === 1) return faux.message(faux.toolCall("submit", { answer: 42 }), { stopReason: "toolUse" });
    if (answered) return faux.message("Submitted.");
    // In a session of its own (the host runner, workflow/host-session.ts), submit takes the DSL's envelope: the record under `value`.
    const submitTool = [...context.messages.flatMap((m) => m.toolsAdded ?? []), ...(context.tools ?? [])].find((tool) => tool.name === "submit");
    const params = submitTool?.parameters;
    const enveloped = Boolean(params?.properties?.value && Object.keys(params.properties).length === 1 && params.required?.includes("value"));
    const submit = faux.message(faux.toolCall("submit", enveloped ? { value: { answer: 42 } } : { answer: 42 }), { stopReason: "toolUse" });
    // "Answer once <file> exists.": the node submits when the test has made that file.
    const gate = /Answer once (\S+?) exists\./.exec(first)?.[1];
    if (gate) return untilExists(gate).then(() => submit);
    const ms = first.includes("Take your time") ? 60_000 : first.includes("Answer soon") ? 1_500 : 0;
    return ms ? slow(faux, ms, "").then((m) => (m.stopReason === "aborted" ? m : submit)) : submit;
  }
  // A follow-up that asks the person: the question its turn ends on.
  if (users.length > 1 && last === "Ask me now.") return answered ? faux.message("Asked.") : faux.message(faux.toolCall("ask_person", { question: "Which one?" }), { stopReason: "toolUse" });
  // Asks the person through ask_person; for an agent without it the call fails, and the reply goes on without asking.
  // "Pick a region once <file> exists." asks only once the test has made that file, and then makes `<file>.asked`.
  if (first.includes("Pick a region")) {
    const gate = /^Pick a region once (\S+) exists\.$/.exec(first)?.[1];
    const ask = () => faux.message(faux.toolCall("ask_person", { question: "Which region should I use?" }), { stopReason: "toolUse" });
    // It says it asked by `<file>.asked`: the run's own store is its process's alone while it lives.
    if (users.length === 1 && !answered) return gate ? untilExists(gate).then(async () => ((await import("node:fs")).writeFileSync(`${gate}.asked`, ""), ask())) : ask();
    return faux.message(JSON.stringify({ region: users.length === 1 ? "us" : last.trim() }));
  }
  // The run's process says which of these it sees: the server's token must not reach it, the rest must.
  if (first.includes("Which variables do you see?")) {
    const seen = (name) => `${name} ${process.env[name] ? "set" : "unset"}`;
    return faux.message(["AGENTRUN_TOKEN", "TOKEN_COPY", "OPENAI_API_KEY", "AGENT_MODEL_PRICE"].map(seen).join("; "));
  }
  // A follow-up that fetches the public page once more with web_fetch, then says so.
  if (users.length > 1 && last === "Fetch again.") {
    const since = context.messages.length - 1 - context.messages.findLastIndex((m) => m.role === "user" && !isReminder(m));
    return since === 0 ? faux.message(faux.toolCall("web_fetch", { url: "http://public.example/" }), { stopReason: "toolUse" }) : faux.message("Fetched again.");
  }
  // Runs monid's /slow, or /used (which bills what it used), each held until it is stopped; then, or on a follow-up (the run stopped), says so.
  const untilStopped = /Run monid's \/(slow|used)\./.exec(first)?.[1];
  if (untilStopped) return results === 0 && users.length === 1 ? faux.message(faux.toolCall(`monid__faux__${untilStopped}`, { body: { name: "Ada" } }), { stopReason: "toolUse" }) : faux.message("Ran.");
  // Searches the web once for what follows "Search the web for ", then answers with the search's answer.
  if (first.includes("Search the web for ")) {
    const query = first.slice(first.indexOf("Search the web for ") + "Search the web for ".length).replace(/\.$/, "");
    return results === 0 ? faux.message(faux.toolCall("web_search", { objective: query, n: 2 }), { stopReason: "toolUse" }) : faux.message(`Found: ${textOf(context.messages.at(-1))}`);
  }
  // Quotes a key read from a file the test names (so the prompt never holds it): in its thinking, in its text (base64),
  // in a tool call's arguments, then in its answer (timeline-redact-all.test.mjs holds that value as a key).
  // Records the first message it was given, exactly as the model received it, then answers (user-row-redact.test.mjs).
  const record = /Record what you got in (\S+) now\.$/.exec(first);
  if (record) {
    process.getBuiltinModule("node:fs").writeFileSync(record[1], first);
    return faux.message("Recorded.");
  }
  // Answers in words, then the JSON a file the test names holds as its last fenced json block: a structured answer that
  // quotes values its request never carried (a held value the run's model requests are cut of; agent-output-schema.test.mjs).
  const fromFile = /^Answer with the json in (\S+)$/.exec(first);
  if (fromFile) return faux.message(`Here is the answer.\n\n\`\`\`json\n${process.getBuiltinModule("node:fs").readFileSync(fromFile[1], "utf8")}\n\`\`\``);
  // Answers in words, then the given JSON as its last fenced json block: an agent's structured answer
  // (agent-output-schema.test.mjs). Read off the message's first line; what a trigger appends after it is quoted back
  // first, as "Handed: ...", so a test reads what the run was handed.
  // With ", then on a retry with this json: <B>", a later message (the output contract's one retry, the server's) is
  // answered with B, its words quoted as "Told: ..."; without it, every message gets the same JSON. "Answer in prose,
  // then on a retry with this json: <B>" answers the first message with no json block at all.
  // "Save <path>, then answer with this json: <J>" / "Save <path>, then embed it.": a write of <path>, then the answer:
  // J as its json block, or the file embedded in Markdown (run-artifact.test.mjs: a run's main artifact).
  const saved = /^Save (\S+), then (?:answer with this json: (.+)|embed it\.)$/.exec(first);
  if (saved) {
    if (results === 0) return faux.message(faux.toolCall("write", { path: saved[1], content: "made by the run\n" }), { stopReason: "toolUse" });
    return faux.message(saved[2] === undefined ? `Here it is.\n\n![The cut](${saved[1]})` : `Here is the answer.\n\n\`\`\`json\n${saved[2]}\n\`\`\``);
  }
  const [line, ...rest] = first.split("\n");
  const structured = /^Answer (?:with this json: (.+?)|in prose)(?:, then on a retry with this json: (.+))?$/.exec(line ?? "");
  if (structured) {
    const retry = users.length > 1 && structured[2] !== undefined;
    const json = retry ? structured[2] : structured[1];
    const told = users.length > 1 ? `\n\nTold: ${last}` : "";
    return faux.message(`Here is the answer.${rest.join("\n").trim() ? `\n\nHanded: ${rest.join("\n").trim()}` : ""}${told}${json === undefined ? "" : `\n\n\`\`\`json\n${json}\n\`\`\``}`);
  }
  // Quotes what its system prompt says from "End your final answer" on (the output contract, agent-output-schema.test.mjs),
  // else NO CONTRACT.
  if (first === "Quote the output contract.") {
    // pi carries the run's system sections as system messages too (as "Use the skill that fits:" reads them below).
    const sectionText = (part) => (typeof part === "string" ? part : Array.isArray(part) ? part.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "");
    const system = [context.systemPrompt ?? "", ...context.messages.filter((m) => m.role === "system").flatMap((m) => [textOf(m), ...Object.values(m.sections ?? {}).map(sectionText)])].join("\n");
    const at = system.indexOf("End your final answer");
    return faux.message(at < 0 ? "NO CONTRACT" : system.slice(at));
  }
  // Answers with a console link and the key in a file, in a URL's query (answer-urls.test.mjs).
  const linked = /^Answer with the console link and the key in (\S+)$/.exec(first);
  if (linked) {
    const key = process.getBuiltinModule("node:fs").readFileSync(linked[1], "utf8").trim();
    return faux.message(`Open http://127.0.0.1:7340/#/runs/01a1a961-3257-7131-a652-c6fb78880244?x=1 and see https://api.example/v1?k=${key}&y=2 for it.`); // key-gate: loopback-rule a console link an agent's answer gives, as text
  }
  const quote = /^Quote the key in (\S+)$/.exec(first);
  if (quote) {
    const key = process.getBuiltinModule("node:fs").readFileSync(quote[1], "utf8").trim();
    if (results === 0) return faux.message([faux.thinking(`I hold ${key} now.`), faux.text(`The key is ${Buffer.from(key).toString("base64")}.`), faux.toolCall("read", { path: `notes/${key}.txt` })], { stopReason: "toolUse" });
    return faux.message(`Done with ${key}.`);
  }
  // Runs monid's /person/enrich (priced at once), then /slow (held until stopped, or cut by a crash), then answers.
  if (first.includes("Run monid's /person/enrich, then its slow endpoint.")) {
    const steps = [["monid__faux__person__enrich", { body: { name: "Ada" } }], ["monid__faux__slow", { body: { name: "Ada" } }]];
    return results < steps.length ? faux.message(faux.toolCall(...steps[results]), { stopReason: "toolUse" }) : faux.message("Ran.");
  }
  // Runs the faux endpoint of monid's it names (monid:faux/person/search is monid__faux__person__search): one call in the
  // first turn, then, in each turn after it (a raised cap's follow-up), one more call, or two with "twice"; then answers
  // with the last result.
  const again = /Run monid's \/(\S+), called again after a raise/.exec(first)?.[1];
  if (again) {
    const calls = first.includes("twice") ? 2 * users.length - 1 : users.length;
    return results < calls ? faux.message(faux.toolCall(`monid__faux__${again.replaceAll("/", "__")}`, { body: { name: "Ada" } }), { stopReason: "toolUse" }) : faux.message(`Ran: ${textOf(context.messages.at(-1))}`);
  }
  // Runs monid's /person/enrich under its wire name; then answers with the run's result.
  if (first.includes("Enrich with monid")) {
    return results === 0 ? faux.message(faux.toolCall("monid__faux__person__enrich", { body: { name: "Ada" } }), { stopReason: "toolUse" }) : faux.message(`Ran: ${textOf(context.messages.at(-1))}`);
  }
  // Uses the skill that fits, as a run told of its skills on demand does: reads the SKILL.md whose path its system prompt
  // names, then answers with the skill's FORMAT-LINE as the file has it. A prompt that already holds the skill's text says
  // BODY-INLINED; one that names no skill's file says so.
  if (first.startsWith("Use the skill that fits:")) {
    const sectionText = (part) => (typeof part === "string" ? part : Array.isArray(part) ? part.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "");
    const system = [context.systemPrompt ?? "", ...context.messages.filter((m) => m.role === "system").flatMap((m) => [textOf(m), ...Object.values(m.sections ?? {}).map(sectionText)])].join("\n");
    if (/^FORMAT-LINE:/m.test(system)) return faux.message("BODY-INLINED");
    if (!answered) {
      const path = /\((\.agents\/skills\/[^)\s]+\/SKILL\.md)\)/.exec(system)?.[1];
      return path ? faux.message(faux.toolCall("read", { path }), { stopReason: "toolUse" }) : faux.message("NO SKILL LISTED");
    }
    return faux.message(/^FORMAT-LINE:.*$/m.exec(textOf(context.messages.at(-1)))?.[0] ?? "NO FORMAT IN THE FILE");
  }
  // Reads each path its first message lists with read, one per turn, then says so; "once <file> exists" holds the first
  // read until the test has made that file (and planted what the reads need).
  const reads = /^Read these paths(?: once (\S+) exists)?: (.*)$/s.exec(first);
  if (reads) {
    const paths = JSON.parse(reads[2]);
    const call = () => faux.message(faux.toolCall("read", { path: paths[results] }), { stopReason: "toolUse" });
    if (results >= paths.length) return faux.message("Read them.");
    return reads[1] && results === 0 ? untilExists(reads[1]).then(call) : call();
  }
  // Fetches each URL its first message lists with web_fetch (or the tool it names), one per turn, then says so.
  const fetches = /^Fetch these pages(?: with (\w+))?: (.*)$/s.exec(first);
  if (fetches) {
    const urls = JSON.parse(fetches[2]);
    return results < urls.length ? faux.message(faux.toolCall(fetches[1] ?? "web_fetch", { url: urls[results] }), { stopReason: "toolUse" }) : faux.message("Fetched.");
  }
  // Researches: web_search, then web_fetch of the public page, then report.md citing the page it read, then says so.
  const topic = /^Research (.+) on the web and write report\.md\.$/s.exec(first)?.[1];
  if (topic) {
    const found = (index) => JSON.parse(textOf(context.messages.filter((m) => m.role === "toolResult")[index]));
    if (results === 0) return faux.message(faux.toolCall("web_search", { objective: topic, n: 2 }), { stopReason: "toolUse" });
    if (results === 1) return faux.message(faux.toolCall("web_fetch", { url: "http://public.example/" }), { stopReason: "toolUse" });
    if (results === 2) return faux.message(faux.toolCall("write", { path: "report.md", content: `# ${topic}\n\n${found(1).text?.includes("forty-two") ? "The answer is forty-two" : "No answer"} (${found(1).title}, ${found(1).url}).\n` }), { stopReason: "toolUse" });
    return faux.message("Wrote report.md.");
  }
  // Searches the web once for what its first message says, with web_search, then says so.
  const query = /^Search the web for (.+)$/s.exec(first)?.[1];
  if (query) return results === 0 ? faux.message(faux.toolCall("web_search", { objective: query, n: 3 }), { stopReason: "toolUse" }) : faux.message("Searched.");
  // A follow-up that browses once more: a snapshot, then what it saw.
  if (browse && users.length > 1 && last === "Browse the example page again.") return answered ? faux.message(`Seen again: ${textOf(context.messages.at(-1))}`) : faux.message(faux.toolCall("snapshot", {}), { stopReason: "toolUse" });
  // "Browse the example page, then ask me once <file> exists.": a snapshot, then, once the test has made that file, an
  // ask_person whose question is `<file>.echo`'s text (a model that repeats what it was given); answered, it says it again.
  const browseAsk = /^Browse the example page, then ask me once (\S+) exists\.$/.exec(first)?.[1];
  if (browse && browseAsk) {
    const echo = async () => (await import("node:fs/promises")).readFile(`${browseAsk}.echo`, "utf8").catch(() => "Which one?");
    if (results === 0) return faux.message(faux.toolCall("snapshot", {}), { stopReason: "toolUse" });
    if (users.length === 1 && results === 1) return untilExists(browseAsk).then(async () => faux.message(faux.toolCall("ask_person", { question: await echo() }), { stopReason: "toolUse" }));
    return echo().then((text) => faux.message(`Noted: ${text}`));
  }
  // "Browse the example page once <file> exists." answers, its browser still open, only once the test has made that file.
  const browseGate = /^Browse the example page once (\S+) exists\.$/.exec(first)?.[1];
  // With `<file>.echo` there too, it answers that file's text instead (a model that repeats what it was given).
  if (browse && results > 0 && browseGate) return untilExists(browseGate).then(async () => faux.message(await (await import("node:fs/promises")).readFile(`${browseGate}.echo`, "utf8").catch(() => `Seen: ${textOf(context.messages.at(-1))}`)));
  if (browse) return results === 0 ? faux.message(faux.toolCall("snapshot", {}), { stopReason: "toolUse" }) : faux.message(`Seen: ${textOf(context.messages.at(-1))}`);
  // A follow-up whose answer starts only after a minute: a stop before then cuts it before its first content.
  if (users.length > 1 && last === "Slowly, please.") return slow(faux, 60_000, "Done slowly.");
  // "Write a file, then signal <file> and wait.": a write, then a request that makes <file> as it starts and answers only
  // after a minute, so a stop cuts it after the tool round; a follow-up then answers at once.
  const signalWait = /^Write a file, then signal (\S+) and wait\.$/.exec(first);
  if (signalWait) {
    if (users.length > 1) return faux.message("Went on.");
    if (results === 0) return faux.message(faux.toolCall("write", { path: "a.md", content: "a" }), { stopReason: "toolUse" });
    return import("node:fs").then(({ writeFileSync }) => (writeFileSync(signalWait[1], ""), slow(faux, 60_000, "Done slowly.")));
  }
  // Review F3: an answer; a follow-up whose turn says something with a call, then holds (the person stops it); a last
  // follow-up answered with nothing (as a /compact is).
  if (first.includes("Answer, reread, then compact.")) {
    if (users.length === 1) return faux.message("Report written.");
    if (users.length === 2) return results === 0 ? faux.message([faux.text("Let me reread the report first."), faux.toolCall("read", { path: "report.md" })], { stopReason: "toolUse" }) : slow(faux, 60_000, "Reread it.");
    return faux.message("");
  }
  // Holds its first answer until the first file exists, and the answer to the person's first message until the second
  // does: a later message lands while that second turn works.
  const twice = /Hold twice, until (\S+) and then (\S+)\./.exec(first);
  if (twice) {
    if (users.length === 1) return untilExists(twice[1]).then(() => faux.message("Answer 1."));
    if (users.length === 2) return untilExists(twice[2]).then(() => faux.message("Answer 2."));
    return faux.message("Answer 3.");
  }
  // "Say the JSON password back on the next turn.": the same, but the value is the `password` of the first message's JSON
  // object, read as JSON reads it (its escapes decoded), as a model that reads the object would say it.
  if (first.endsWith("Say the JSON password back on the next turn.")) return faux.message(users.length > 1 ? `It was ${JSON.parse(/\{.*?\}/.exec(first)?.[0] ?? "{}").password}.` : "Noted.");
  // "Say the password back on the next turn.": the first turn answers "Noted."; a later turn says the bare value after the
  // first message's `password:`, never its name, as an answer that quotes a value alone would (person-text-scrub.test.mjs).
  if (first.endsWith("Say the password back on the next turn.")) return faux.message(users.length > 1 ? `It was ${/password: (\S+)/.exec(first)?.[1]}.` : "Noted.");
  // "Echo this on the next turn.": the first turn answers "Noted."; a later turn quotes the first message whole, what the
  // person typed a turn before (person-text-scrub.test.mjs).
  if (first.endsWith("Echo this on the next turn.")) return faux.message(users.length > 1 ? `You said: ${first}` : "Noted.");
  // Holds its first answer until the file exists; the person's follow-up, placed at that answer's end with it, is
  // answered in a run of its own.
  const held = /Hold the answer until (\S+)\./.exec(first)?.[1];
  if (held) return users.length > 1 ? faux.message("Answer 2.") : untilExists(held).then(() => faux.message("Answer 1."));
  // Holds its answer until the file exists, then answers as the default does, echoing the message: what the message held
  // reaches the answer too (timeline-trigger-secret.test.mjs).
  const echoed = /Hold, then echo, until (\S+)\./.exec(first)?.[1];
  if (echoed) return untilExists(echoed).then(() => faux.message(`On ${last}: done.`));
  if (first.includes("six times seven")) return faux.message([faux.thinking("six times seven"), faux.text("The answer is 42.")]);
  // An answer of nothing on the run's first message, as below; the message after it (the server's, when a turn ends with
  // no answer) answered with its words quoted ("Went on: <its words>"), or with ", then with this json: <J>" with J as
  // its last fenced json block. "Write a note, then ...": a write first, its result in the turn before the empty answer.
  const silentFirst = /^(Write a note, then a|A)nswer with nothing, then (?:go on when told\.|with this json: (.+))$/.exec(first);
  if (silentFirst) {
    if (silentFirst[1] === "Write a note, then a" && results === 0) return faux.message(faux.toolCall("write", { path: "note.md", content: "noted" }), { stopReason: "toolUse" });
    if (users.length === 1) return faux.message([faux.thinking("Thinking it over."), faux.text("")]);
    return faux.message(silentFirst[2] === undefined ? `Went on: ${last}` : `Here is the answer.\n\n\`\`\`json\n${silentFirst[2]}\n\`\`\``);
  }
  // "Answer with nothing to anyone once <file> exists.": the first answer, held until the test has made that file, and
  // every later one, nothing (a person's follow-up that shows no text, as a CLI's /compact does).
  const silentHeld = /^Answer with nothing to anyone once (\S+) exists\.$/.exec(first);
  if (silentHeld) return users.length === 1 ? untilExists(silentHeld[1]).then(() => faux.message("")) : faux.message("");
  // An answer of nothing: one empty thinking block and one empty text block, a stop with no tool call.
  if (first.includes("Answer with nothing")) return faux.message([faux.thinking(""), faux.text("")]);
  // "Keep <word> everywhere.": a write of <word> to a file, a read of it back, then an answer that says it (in its
  // thinking too); a follow-up's answer quotes the follow-up (run-purge-sweep.test.mjs: every copy a run makes).
  const keep = /^Keep (\S+) everywhere\.$/.exec(first)?.[1];
  if (keep) {
    if (users.length > 1) return faux.message(`Again: ${last}`);
    if (results === 0) return faux.message(faux.toolCall("write", { path: "kept.md", content: `${keep}\n` }), { stopReason: "toolUse" });
    if (results === 1) return faux.message(faux.toolCall("read", { path: "kept.md" }), { stopReason: "toolUse" });
    return faux.message([faux.thinking(`Thinking of ${keep}`), faux.text(`Kept ${keep}.`)]);
  }
  if (first.includes("Write the report")) {
    if (answered) return faux.message("I wrote report.md.");
    return faux.message(faux.toolCall("write", { path: "report.md", content: "# Report\n\nThe answer is 42.\n" }), { stopReason: "toolUse" });
  }
  // A call that succeeds, then one that fails (the file is not there), then the answer.
  if (first.includes("Write a note, then read a missing one")) {
    if (results === 0) return faux.message(faux.toolCall("write", { path: "note.md", content: "noted" }), { stopReason: "toolUse" });
    if (results === 1) return faux.message(faux.toolCall("read", { path: "missing.md" }), { stopReason: "toolUse" });
    return faux.message("Wrote one, missed one.");
  }
  // One request that calls a tool, then the run's process exits on the next, without releasing the run.
  if (first.includes("Crash after one request")) {
    if (results === 0) return faux.message(faux.toolCall("write", { path: "note.md", content: "noted" }), { stopReason: "toolUse" });
    process.exit(3);
  }
  // A tool name past what the agent store keeps (256 characters): pi answers that no such tool exists.
  if (first.includes("Call a tool with a long name")) return results === 0 ? faux.message(faux.toolCall("t".repeat(300), {}), { stopReason: "toolUse" }) : faux.message("Called it.");
  // "Take your time, and mark <file> as you start, until <gate>.": marks <file> as the request goes out, then holds until
  // <gate> exists (a claim-loss test releases the next claim's turn as soon as it is claimed, without sleeping a minute).
  const markedUntil = /Take your time, and mark (.+?) as you start, until (.+)\.$/.exec(last);
  if (markedUntil) return import("node:fs").then(({ writeFileSync }) => (writeFileSync(markedUntil[1], ""), untilExists(markedUntil[2]).then(() => faux.message("Done slowly."))));
  // "Take your time, and mark <file> as you start.": the file says the request is out (a run reads working before it is).
  // The path as given, spaces and all (a temporary directory may have them).
  const marked = /Take your time, and mark (.+?) as you start\./.exec(last);
  if (marked) return import("node:fs").then(({ writeFileSync }) => (writeFileSync(marked[1], ""), slow(faux, 60_000, "Done slowly.")));
  if (last.includes("Take your time")) return slow(faux, 60_000, "Done slowly.");
  // Answers only once it is stopped: the answer lands after the stop, the race the server must not read as an answer.
  if (first.includes("Answer when stopped") && users.length === 1) return new Promise((resolve) => faux.signal?.addEventListener("abort", () => resolve(faux.message("Stopped, but here is the answer.")), { once: true }));
  if (first.includes("Answer soon") && users.length === 1) return slow(faux, 1_500, "Soon.");
  // "Answer once <file> exists.": the test says when, by making the file.
  const once = /^Answer once (\S+) exists\.$/.exec(first);
  if (once && users.length === 1) return untilExists(once[1]).then(() => faux.message("Now."));
  // "Hold the follow-up until <file>.": the first turn answers at once; a follow-up's turn waits for the file.
  const followHeld = /^Hold the follow-up until (\S+)\.$/.exec(first);
  if (followHeld) return users.length === 1 ? faux.message("First.") : untilExists(followHeld[1]).then(() => faux.message("Followed."));
  // "Fail in these words: <text>": the provider refuses the request in exactly <text>.
  const failWords = /^Fail in these words: (.+)$/.exec(first);
  if (failWords) return faux.message("", { stopReason: "error", errorMessage: failWords[1] });
  // "Fail once <file> exists.": works until the test makes the file, then the provider refuses the request.
  const failOnce = /^Fail once (.+?) exists\.$/.exec(first);
  if (failOnce && users.length === 1) return untilExists(failOnce[1]).then(() => faux.message("", { stopReason: "error", errorMessage: "the provider refused the request" }));
  // A follow-up whose answer stops at its length (max output tokens): text, no tool call, stopReason "length".
  if (first.includes("Stop the follow-up at its length") && users.length > 1) return faux.message("The follow-up's answer, cut at its length", { stopReason: "length" });
  // A provider error long enough to be cut on its Timeline row, echoing the key it was sent across the summary's cut (its
  // 497 characters, after "Model request failed: ") and the text's (1997), 20 of its characters before each; and one that echoes the key base64-encoded (timeline-key-words.test.mjs holds
  // CUT_KEY as a key).
  if (first.includes("Fail across the cut")) return faux.message("", { stopReason: "error", errorMessage: `${"a".repeat(455)}${CUT_KEY}${"b".repeat(1977 - 455 - CUT_KEY.length)}${CUT_KEY} end` });
  // The key echoed on line after line, far past what a Timeline row shows.
  if (first.includes("Fail repeating a held key")) return faux.message("", { stopReason: "error", errorMessage: `${CUT_KEY}\n`.repeat(200) });
  // The key echoed with a line break in its middle, as a provider that wraps long lines would.
  if (first.includes("Fail with a wrapped key")) return faux.message("", { stopReason: "error", errorMessage: `401 {"message":"Key ${CUT_KEY.slice(0, 18)}\n${CUT_KEY.slice(18)} is not valid"}` });
  if (first.includes("Fail echoing an encoded key")) return faux.message("", { stopReason: "error", errorMessage: `401 {"message":"Key ${Buffer.from(CUT_KEY).toString("base64")} is not valid"}` });
  // An answer that quotes the held key, plainly and base64-encoded (final-answer-redact.test.mjs holds CUT_KEY as a key).
  if (first.includes("Answer quoting the held key.")) return faux.message(`Here it is: ${CUT_KEY} and ${Buffer.from(CUT_KEY).toString("base64")}. The rest stays.`);
  // An answer that prints PLUS_KEY as string literals joined by "+": in chunks of 16, one a line, or in halves at a "+".
  if (first.includes("Answer printing the plus key in lines.")) return faux.message(["The body:", "const body =", ...PLUS_KEY.match(/.{16}/g).map((chunk) => `  "${chunk}" +`), '  "";'].join("\n"));
  if (first.includes("Answer printing the plus key in halves.")) return faux.message(`The body: const body = "${PLUS_KEY.slice(0, 31)}" + "${PLUS_KEY.slice(31)}";`);
  // A long answer (about 50 KB) that quotes the held key near its end.
  if (first.includes("Answer at length quoting the held key.")) return faux.message(`${"word ".repeat(10_000)}near the end ${CUT_KEY} done.`);
  // A workflow's llm call that answers with the held key, and one whose provider echoes it in its error (graph-redact.test.mjs).
  if (first.includes("Answer the graph with the held key.")) return faux.message(`Graph: ${CUT_KEY} here, and ${["later", "held", "zyxwvutsrq"].join("-")} too.`);
  if (first.includes("Fail the graph call echoing the held key.")) return faux.message("", { stopReason: "error", errorMessage: `500 {"message":"Key ${CUT_KEY} is not valid"}` });
  // A provider error of about 4 KB that quotes the held key again and again, so one copy sits across any cut at 2000.
  if (first.includes("Fail the graph call at length.")) return faux.message("", { stopReason: "error", errorMessage: `500 ${`${CUT_KEY} `.repeat(110)}` });
  // About 1 MB of "sk-" runs, a space every 8 K: each run is one long sk- shape that every third character starts again.
  if (first.includes("Answer with a megabyte of sk- runs.")) return faux.message(`${"sk-".repeat(2730)} `.repeat(128));
  // An answer quoting a value no key holds yet (final-answer-redact.test.mjs saves it as one after the run).
  if (first.includes("Answer quoting the later key.")) return faux.message(`Later: ${["not-a-secret", "later-key-0123456789abcdef"].join("-")} ends here.`);
  // A provider error quoting what the message gave it after "Fail quoting: " (server-secrets.test.mjs: a webhook trigger's
  // secret in each of its spellings), as a gateway that echoes a header would.
  // The same, of a value the message holds reversed (runner-trigger-secret.test.mjs): the value reaches the run only through
  // the provider's error, never as the person's own words.
  if (first.startsWith("Fail quoting reversed: ")) return faux.message("", { stopReason: "error", errorMessage: `500 {"message":"The hook said ${first.slice("Fail quoting reversed: ".length).split(" ").map((one) => [...one].reverse().join("")).join(" ")}"}` });
  if (first.startsWith("Fail quoting: ")) return faux.message("", { stopReason: "error", errorMessage: `500 {"message":"The hook said ${first.slice("Fail quoting: ".length)}"}` });
  // A provider error that is no 401 but echoes the key it was sent.
  if (first.includes("Fail echoing a held key")) return faux.message("", { stopReason: "error", errorMessage: '500 {"message":"Key not-a-secret-echoed-key-0123 is not valid"}' });
  // A provider's content filter stopping the answer, in pi-ai's words for it on each API (its stop reason "error"): the
  // Responses API's incomplete answer, Chat Completions' finish_reason, and the Messages API's refusal with no explanation.
  const filtered = /Stop on the content filter \((responses|completions|anthropic)\)/.exec(first)?.[1];
  if (filtered) return faux.message("", { stopReason: "error", errorMessage: { responses: "Response incomplete: content_filter", completions: "Provider finish_reason: content_filter", anthropic: "The model refused to complete the request" }[filtered] });
  // A provider's refusal on a safety policy, in pi-ai's words for a Responses stream that ended response.failed: the
  // error's code, then the provider's words (content-filter.test.mjs pins them on pi-ai itself).
  const policy = /Stop on the safety policy \((cyber_policy|bio_policy|server_error)\)/.exec(first)?.[1];
  if (policy) return faux.message("", { stopReason: "error", errorMessage: `${policy}: This content was flagged for possible risk. Apply for an access program before retrying.` });
  // pi-ai's words for a provider that refused the key (401), as a model request on any tier would end.
  if (first.includes("Fail with a refused key")) return faux.message("", { stopReason: "error", errorMessage: '401: {"message":"User not found","code":401}' });
  // A final stop of the model's own with no text (turn-record.test.mjs): one empty text block (and an empty thinking
  // block), only a thinking block, or no content at all; as
  // the first answer, or as a follow-up's after an answer with text.
  if (first.includes("Answer with one empty text block.")) return faux.message([faux.thinking(""), faux.text("")]);
  if (first.includes("Answer only by thinking.") || last === "Now answer only by thinking.") return faux.message([faux.thinking("Nothing to add.")]);
  if (first.includes("Answer with no content.") || last === "Now answer with no content.") return faux.message([]);
  // A stop at the length limit (the model's max output tokens): text and no tool call, as a first answer or a follow-up's.
  if (first.includes("Answer until the length runs out.") || last === "Now answer until the length runs out.") return faux.message("Cut short: the length ran out", { stopReason: "length" });
  // One answer asks for two fetches (no such tool here, so both fail), then the turn stops with no text, or says so.
  if (first.includes("Fetch two pages at once and both fail")) {
    if (results === 0) return faux.message([faux.toolCall("web_fetch", { url: "http://a.example/" }), faux.toolCall("web_fetch", { url: "http://b.example/" })], { stopReason: "toolUse" });
    return faux.message(first.includes("then say so.") ? "Both failed." : []);
  }
  // A long tool phase on pi: two fetches, each held until its file exists (faux-web-hold.mjs), then the answer.
  const gated = /Fetch the pages held until (\S+) and (\S+)\./.exec(first);
  if (gated) return results < 2 ? faux.message(faux.toolCall("web_fetch", { url: `http://public.example/hold?until=${encodeURIComponent(gated[results + 1])}` }), { stopReason: "toolUse" }) : faux.message("Fetched both.");
  if (first.includes("Fail")) return faux.message("", { stopReason: "error", errorMessage: "the faux model failed on purpose" });
  if (first.includes("as JSON")) return faux.message(first.includes("wrongly") ? '{"answer": "forty-two"}' : '```json\n{"answer": 42}\n```');
  // "Start a watcher of <n> seconds.": a background command, an answer once it started, then one to the word of its end.
  const watcher = /^Start a watcher of (\d+) seconds\.$/.exec(first)?.[1];
  if (watcher) {
    if (last.startsWith("Background process ")) return faux.message("Saw it end.");
    return results === 0 ? faux.message(faux.toolCall("bash_background", { command: `sleep ${watcher}` }), { stopReason: "toolUse" }) : faux.message("Started.");
  }
  return faux.message(`On ${last}: done.`);
}
