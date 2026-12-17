// OpenRouter kept off the network for a test file whose server reads its public Decisions catalog (GET
// /api/v1/models?output_modalities=decisions: a server started without --faux reads it for capabilities). Installed
// once at the file's top, before its servers start, it answers that read (that method, path and query) here as OpenRouter being unavailable (503), so
// the catalog stays unread, as under --faux. Any other request to openrouter.ai is refused and noted in `refused`, for
// the file's last test to read; the catalog reads answered here are counted in `catalogReads`. It is never restored: each
// test file runs in its own process, so interception lasts until that process exits, and a provider created late (after
// the last test, during teardown) still reads through it and never reaches OpenRouter.
const onOpenRouter = (url) => url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai");

export function offlineOpenRouter() {
  const seen = { catalogReads: 0, refused: [] };
  const fetchAsGiven = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    if (!onOpenRouter(url)) return fetchAsGiven(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // The Decisions catalog read alone: another method or another list on the same path is refused and noted.
    if (method === "GET" && url.pathname === "/api/v1/models" && url.searchParams.get("output_modalities") === "decisions") {
      seen.catalogReads += 1;
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "OpenRouter is not reached from this test" } }), { status: 503, headers: { "content-type": "application/json" } }));
    }
    seen.refused.push(`${method} ${url.hostname}${url.pathname}${url.search}`);
    return Promise.reject(new Error("this test reaches nothing on openrouter.ai"));
  };
  return seen;
}
