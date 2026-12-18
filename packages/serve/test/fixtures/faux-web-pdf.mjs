// web_fetch's and web_save's network for the PDF tests (web-fetch-pdf-save.test.mjs): one public host serving a PDF as
// application/pdf and the same bytes under a text type. No socket: names resolve from a table and each answer is made here.
export const PDF = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";

export default function web() {
  return {
    lookup: async (host) => {
      if (host === "docs.example") return ["93.184.216.44"];
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    },
    fetchImpl: async (url) => {
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { status: 200, headers: { "content-type": "text/plain" } });
      if (url.pathname === "/report.pdf") return new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
      if (url.pathname === "/mislabelled") return new Response(PDF, { status: 200, headers: { "content-type": "text/plain" } });
      return new Response("Not here.", { status: 404, headers: { "content-type": "text/plain" } });
    },
  };
}
