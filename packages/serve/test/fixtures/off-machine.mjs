// A test file whose code under test reaches a host off this machine (a provider's API it reads in the background, a
// model it would call with a test key) answers that host here instead. node --test runs each test file in a process of
// its own, so the swap of the global fetch is that file's alone; it is put back once the file is done.
import { after } from "node:test";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** For the rest of this test file: a fetch to one of `hosts` is answered here as a host that can't be reached (a
 *  TypeError, as fetch throws for one), never sent; one to any other host off this machine is refused the same way and
 *  recorded in `refused`, for the file's last row to say none was; loopback goes through. */
export function answerOffMachine(hosts) {
  const answered = new Set(hosts);
  const refused = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (LOOPBACK.has(url.hostname)) return real(input, init);
    if (answered.has(url.hostname)) throw new TypeError(`fetch failed: ${url.host} is not reached from this test`);
    refused.push(url.href);
    throw new TypeError(`a fetch to ${url.host} was refused: no test here leaves this machine`);
  };
  after(() => {
    globalThis.fetch = real;
  });
  return { refused };
}
