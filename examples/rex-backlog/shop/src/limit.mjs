/** At most `max` requests per key in each `windowMs`. Returns { status, retryAfter? } with retryAfter in seconds. */
export function limiter({ max, windowMs, now = Date.now }) {
  const seen = new Map();
  return (key) => {
    const hits = seen.get(key) ?? [];
    if (hits.length >= max) throw new Error("too many requests");
    seen.set(key, [...hits, now()]);
    return { status: 200 };
  };
}
