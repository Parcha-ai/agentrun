// Browserbase kept off the network for a test file whose server holds a test key for it (never a real one). Such a
// server lists the project's sessions to recover (GET /v1/sessions) and makes a sign-in's context (POST /v1/contexts);
// Browserbase refuses a test key, 401. Installed once at the file's top, before its servers start, this answers those
// two requests here with that same 401, so the file runs as it did, off the network. Any other request to
// browserbase.com is refused and noted in `refused`, for the file's last test to read; the ones answered here are
// counted in `answered`. It is never restored: each test file runs in its own process, so interception lasts until that
// process exits, and a request made late (after the last test, during teardown) still goes through it.
const onBrowserbase = (url) => url.hostname === "browserbase.com" || url.hostname.endsWith(".browserbase.com");
const ANSWERED = new Set(["GET api.browserbase.com/v1/sessions", "POST api.browserbase.com/v1/contexts"]);

export function offlineBrowserbase() {
  const seen = { answered: 0, refused: [] };
  const fetchAsGiven = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    if (!onBrowserbase(url)) return fetchAsGiven(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (ANSWERED.has(`${method} ${url.hostname}${url.pathname}`)) {
      seen.answered += 1;
      return Promise.resolve(new Response(JSON.stringify({ statusCode: 401, error: "Unauthorized", message: "a test key, refused here" }), { status: 401, headers: { "content-type": "application/json" } }));
    }
    seen.refused.push(`${method} ${url.hostname}${url.pathname}`);
    return Promise.reject(new Error("this test reaches nothing on browserbase.com"));
  };
  return seen;
}
