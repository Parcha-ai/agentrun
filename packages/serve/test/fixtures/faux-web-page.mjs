// Under --faux only: web_fetch's network with no socket, one public host whose every page's text is
// globalThis.fauxWebText. A test that sets globalThis.fauxWebError has the network throw an error of those words
// instead, which web_fetch does not catch: the tool itself throws.
export default function web() {
  if (globalThis.fauxWebError) throw new Error(globalThis.fauxWebError);
  return {
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async () => new Response(globalThis.fauxWebText ?? "A page.", { status: 200, headers: { "content-type": "text/plain" } }),
  };
}
