// A vendor's CDP URL is handed to a run's driver only when it is one session's (browser.ts cdpUrlProblem): wss: on the
// vendor's domain, with no account key in its query, in any case or spelling, and no user or password. A session's own
// token (Browserbase's signingKey, Kernel's jwt) is what it may carry. The words never carry the URL.
import assert from "node:assert/strict";
import test from "node:test";
import { cdpUrlProblem } from "../dist/browser.js";

const SECRET = "not-a-secret-canary-4455001";

test("a CDP URL with a session's own token is handed over", () => {
	assert.equal(cdpUrlProblem(`wss://connect.browserbase.com/?signingKey=${SECRET}`, "Browserbase", "browserbase.com"), undefined);
	assert.equal(cdpUrlProblem(`wss://abc.kernel.sh:8443/browser/cdp?jwt=${SECRET}`, "Kernel", "kernel.sh"), undefined);
});

test("a CDP URL that carries an account key in its query, in any case or spelling, is refused in words that never carry it", () => {
	for (const name of ["apiKey", "APIKEY", "api_key", "Api-Key", "key", "KEY"]) {
		const problem = cdpUrlProblem(`wss://connect.browserbase.com/?signingKey=s&${name}=${SECRET}`, "Browserbase", "browserbase.com");
		assert.match(problem ?? "", /carries an account key in its query/, `${name} is refused`);
		assert.ok(!problem.includes(SECRET), "the words never carry the key");
	}
});

test("a CDP URL with a user or password in it is refused", () => {
	const problem = cdpUrlProblem(`wss://user:${SECRET}@connect.browserbase.com/?signingKey=s`, "Browserbase", "browserbase.com");
	assert.match(problem ?? "", /carries a user or password/);
	assert.ok(!problem.includes(SECRET));
});
