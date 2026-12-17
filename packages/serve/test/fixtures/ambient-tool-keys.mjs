// The tool keys a machine's environment may hold for its own use, removed before anything in a test process reads them.
// secrets.ts moves every launcher secret out of process.env as it loads, and the preload loads it, so a key left here
// would be held by every server the process starts, past any test file's reach. A test that needs one sets it itself,
// on process.env or through its fake. sqlite-guard-register.mjs imports this first.
export const AMBIENT_TOOL_KEYS = ["PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "BROWSERBASE_API_KEY"];
for (const name of AMBIENT_TOOL_KEYS) delete process.env[name];
