// A stand-in for monid's API (the monid tools' faux fetch, AGENTRUN_SERVE_FAUX_MONID) that tells an endpoint's price and
// refuses every other call with an error echoing the key it was sent, as a vendor that repeats a wrong key back does. Each
// call's path is kept in `calls`.
export const calls = [];

export default async function echoMonid(url, init = {}) {
  const sent = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
  const { pathname } = new URL(String(url));
  calls.push(pathname);
  if (pathname === "/v1/inspect") return Response.json({ price: { type: "PER_CALL", amount: { value: 0.003, currency: "USD" } } });
  return Response.json({ code: 401, message: `Invalid API key: ${sent}` }, { status: 401 });
}
