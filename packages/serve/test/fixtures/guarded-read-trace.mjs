import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const oauth = new URL("../../dist/mcp-oauth.js", import.meta.url).href;
const wrapper = `data:text/javascript,${encodeURIComponent(`
  export * from ${JSON.stringify(oauth)};
  import { feedAt as feed, calendarAt as calendar } from ${JSON.stringify(oauth)};
  import { observedApproval } from ${JSON.stringify(import.meta.url)};
  export const feedAt = observedApproval(feed);
  export const calendarAt = observedApproval(calendar);
`)}`;
let active;
registerHooks({ resolve(name, context, next) {
  if ((name === "../mcp-oauth.js" || name === "./mcp-oauth.js") && /\/dist\/(?:(feed|calendar)\/fetch|guarded-read)\.js$/.test(context.parentURL ?? "")) {
    return { url: wrapper, shortCircuit: true };
  }
  return next(name, context);
} });

export const observedApproval = (check) => (url, signal, ...args) => {
  const { events, token, signalId } = active;
  const trace = [url.href, signalId(signal)];
  events.push(["check", ...trace]);
  // Observe the same promise the caller awaits.
  const result = check(url, signal, ...args);
  void result.then((approved) => {
    if ("refused" in approved) events.push(["refused", ...trace, approved]);
    else {
      token.next = { url: url.href, address: approved.address, signal };
      events.push(["approved", ...trace, approved.address ?? null]);
    }
  }, (error) => events.push(["check error", ...trace, error.name, error.message]));
  return result;
};

export function world(t, { names = {}, replies = {}, fallback = false } = {}) {
  const events = [];
  const token = {};
  const signals = new Map();
  const signalId = (signal) => {
    if (!signals.has(signal)) signals.set(signal, signals.size + 1);
    return signals.get(signal);
  };
  active = { events, token, signalId };
  function send(which, url, init, address) {
    events.push(["send", which, url, address ?? null, init.redirect, signalId(init.signal), init.method ?? null,
      Object.fromEntries(new Headers(init.headers))]);
    assert.deepEqual(token.next, { url, address, signal: init.signal }, "send uses this hop's one approved URL and address");
    token.next = undefined;
    assert.equal(init.redirect, "manual");
    assert.ok(Object.hasOwn(replies, url), `unexpected send to ${url}`);
    return Promise.resolve(replies[url](init, events));
  }
  const network = {
    lookup(host) {
      events.push(["lookup", host]);
      const found = names[host] ?? [];
      return Promise.resolve(typeof found === "function" ? found() : found).then((addresses) => {
        events.push(["addresses", host, addresses]);
        return addresses;
      });
    },
    local: () => [],
    fetch(url, init, address) { assert.equal(this, network); return send("fetch", url, init, address); },
    ...(!fallback && {
      dial(url, init, address) { assert.equal(this, network); return send("dial", url, init, address); },
    }),
  };
  t.mock.method(globalThis, "fetch", (url, init) => send("as written", url, init, undefined));
  return { network, events, sends: () => events.filter(([kind]) => kind === "send") };
}

export function reply({ status = 200, headers, chunks = [], failed } = {}) {
  return (init, events) => {
    let at = 0;
    const stream = [204, 205, 304].includes(status) ? null : new ReadableStream({
      pull(controller) {
        events.push(["pull", at]);
        if (at < chunks.length) controller.enqueue(chunks[at++]);
        else if (failed) return failed(controller, init.signal);
        else controller.close();
      },
      cancel() { events.push(["cancel source"]); },
    }, { highWaterMark: 0 });
    if (stream) {
      const cancel = stream.cancel.bind(stream);
      stream.cancel = (...args) => { events.push(["cancel response"]); return cancel(...args); };
    }
    const response = new Response(stream, { status, headers });
    const get = response.headers.get.bind(response.headers);
    response.headers.get = (name) => {
      if (name === "location") events.push(["location"]);
      return get(name);
    };
    events.push(["response", status]);
    return response;
  };
}

export async function result(label, events, work) {
  try {
    const value = await work;
    events.push([label, typeof value?.body === "string" && value.body.length > 1024 ? { ...value, body: { bytes: Buffer.byteLength(value.body) } } : value]);
    return value;
  } catch (error) {
    events.push([label, error.name, error.message]);
    throw error;
  } finally {
    if (process.env.GUARDED_READ_CAPTURE) appendFileSync(process.env.GUARDED_READ_CAPTURE, JSON.stringify([label, ...events]) + "\n");
  }
}
