// Which built-in call tools only read: the one list the replay (learn/replay-calls.ts) and the workflow engine's effectOf
// (runner/workflow-host.ts, learned-workflow.ts) both read. It imports nothing: the names are the tools' catalog names
// (WEB_FETCH_TOOL, WEB_SEARCH_TOOL, PDF_PAGES_TOOL, LLM_TOOL), which test/read-tools-effect.test.mjs holds equal, so any
// module can import it without pulling in the tools themselves.

/** The built-in tools a call node may run that only read. A read is a call that, run again with the same input, changes
 *  nothing outside the run: a web page or search read, a document's pages drawn into the run's own work/, one model
 *  completion (llm costs money but changes nothing; the run's spend cap books every attempt). Every other built-in is a
 *  write. */
export const READ_TOOLS: readonly string[] = ["web_fetch", "web_search", "pdf_pages", "llm"];

/** Whether a call node's tool (a catalog name) only reads, as the workflow engine's effectOf asks: "read" for a READ_TOOLS
 *  name, "write" for anything else (an MCP tool too, here). */
export const builtInEffect = (tool: unknown): "read" | "write" => (typeof tool === "string" && READ_TOOLS.includes(tool) ? "read" : "write");
