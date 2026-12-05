// A network for web_fetch's tests, with no socket: names resolve from a table, and a fetch answers from a table and
// records what it was asked to dial. Every hostile name here resolves to a private address.
const PAGE = `<html><head><title>Public page</title></head><body><h1>Hello</h1><p>The answer is forty-two.</p>
<a href="/about">About</a> <a href="https://other.example/x#part">Other</a> <a href="mailto:someone@other.example">Mail</a></body></html>`;
/** Plain text of 1,200 numbered paragraphs, about 63,000 characters: past web_fetch's default part and its largest. */
const LONG_NOTES = Array.from({ length: 1_200 }, (_, i) => `Paragraph ${i + 1} of the long notes.`).join("\n\n");

/** The private half of mixed.example: one private answer among public ones is refused. */
const MIXED_PRIVATE = "10.0.0.5"; // key-gate: denylist the private answer the guard must refuse

const NAMES = {
  "public.example": ["93.184.216.34"],
  "redirect.example": ["93.184.216.35"],
  "renamed.example": ["93.184.216.36"],
  "evil.example": ["127.0.0.1"],
  "mixed.example": ["93.184.216.37", MIXED_PRIVATE],
};

/** `{ lookup, fetchImpl }` for publicFetch, and `dialled`, every URL fetchImpl was asked for; `onDial` sees each too. */
export function network(onDial = () => undefined) {
  const dialled = [];
  return {
    dialled,
    lookup: async (host) => {
      if (!Object.hasOwn(NAMES, host)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      return NAMES[host];
    },
    fetchImpl: async (url) => {
      dialled.push(url.href);
      onDial(url.href);
      if (url.href === "http://public.example/") return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      // The same page under a run's own name, so a test can tell which run dialled it.
      if (/^http:\/\/public\.example\/\?run=[\w-]+$/.test(url.href)) return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.href === "http://public.example/notes.txt") return new Response("Plain notes.", { status: 200, headers: { "content-type": "text/plain" } });
      if (url.href === "http://public.example/long.txt") return new Response(LONG_NOTES, { status: 200, headers: { "content-type": "text/plain" } });
      if (url.href === "http://public.example/image.png") return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
      if (url.href === "http://redirect.example/") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9421/v1/models" } });
      // A public redirect to another public host: a budget counts the host it lands on as well as this one.
      if (url.href === "http://redirect.example/notes") return new Response(null, { status: 302, headers: { location: "http://public.example/notes.txt" } });
      if (url.href === "http://renamed.example/") return new Response(null, { status: 301, headers: { location: "http://evil.example/" } });
      return new Response("Not here.", { status: 404, headers: { "content-type": "text/plain" } });
    },
  };
}
