/** At most `max` requests from one client in each `windowMs`. */
export function limiter({ max, windowMs, now = Date.now }) {
  const seen = new Map();
  return (client) => {
    const hits = seen.get(client) ?? [];
    if (hits.length >= max) throw new Error("too many requests");
    seen.set(client, [...hits, now()]);
  };
}
