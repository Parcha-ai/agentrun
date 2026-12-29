import assert from "node:assert/strict";
import { test } from "node:test";
import reply from "../daemon-macos/scripts/agent-faux.mjs";

test("the TextEdit demo submits its edit as a Code Mode script", () => {
	const file = "/private/tmp/agentrun-demos/example/totals-ab12.txt";
	const calls = [];
	reply({ messages: [{ role: "user", content: "Edit " + file }] }, {
		text: (text) => text,
		toolCall: (name, args) => calls.push({ name, args }),
		message: (content) => content,
	});
	assert.equal(calls.length, 1);
	const [{ name, args }] = calls;
	assert.equal(name, "codemode");
	assert.deepEqual(Object.keys(args), ["script"]);
	assert.ok(args.script.includes(file));
	assert.match(args.script, /Pears: 42/);
});
