// The serve backend against a fake serve that keeps serve's held-computer contract (README.md, "What serve needs"): a run
// created with hold: true, its computer reached through /computer/call, its agent started by /start, its steps and
// answer read from its Timeline, the computer kept after the agent's end for the checks, and let go by /computer/release.
// The fake serve's computers are fake worlds and its agents the fake agents. Last, this repository's own serve: the
// preflight, which finds every route the bench needs, and a code-mode run on its CLI start, whose steps the bench counts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FAKE_AGENTS, FakeWorld, helper, SETTINGS_APP } from "../dist/fake-world.js";
import { buildReport, ENTRY, loadSuite, MissingRoute, reportMarkdown, resolveTask, runBench, serveBackend, Store, verifySuite } from "../dist/index.js";
import { arm, fakeTasks, recordOf, store, tmp, withSpec } from "./support.mjs";

const TOKEN = "t0ken";

/** A computer call as serve's record keeps it (serve's computer-calls.ts callRecordOf): method, ok, ms, the error's
 *  code, and for ui.act each step's kind, route and readback, and whether its expect held. */
function callRecordOf(method, params, answer, ms) {
	if (!answer.ok) return { method, ok: false, ms, code: answer.error.code };
	if (method !== "ui.act") return { method, ok: true, ms };
	const kinds = ["press", "set", "perform", "click", "type", "key", "nav", "scroll", "drag"];
	const steps = (answer.value.steps ?? []).map((result, i) => {
		const kind = kinds.find((one) => one in (params.steps?.[i] ?? {})) ?? "step";
		return result.error ? { do: kind, error: result.error.kind } : { do: kind, route: result.route, verified: result.verified };
	});
	return { method, ok: true, ms, steps, ...(answer.value.expect ? { expect: answer.value.expect } : {}) };
}

/** A fake serve: the routes the bench calls, over fake worlds. Like serve, it answers a route it lacks (`lacks`, as
 *  SERVE_CONTRACT names them) 404 "no route" or 405, an agent or run it doesn't have 404 not_found, and, once it has the
 *  agent, a runs body field it keeps none of (`keepsNo`) 422 not_allowed. Its OpenAPI document has RunCreate.hold unless
 *  it keeps no hold, and Run.computer.held unless `noHeld`, which leaves held out of its run reads too. */
async function fakeServe({ holdPolls = 1, endAs, cost = 0.01, refuseRuns = 0, lacks = [], lackStatus = 404, keepsNo = [], noHeld = false, agents: extraAgents = {}, words = false, maxCalls = 200, lateRows = false, replay, skewMs = 0 } = {}) {
	/** The fake serve's own clock, `skewMs` off the bench's: every time it writes is on it. */
	const serveNow = (at = Date.now()) => new Date(at + skewMs).toISOString();
	const agents = new Map();
	const runs = new Map();
	const requests = [];
	let refused = 0;
	const fake = { pending: undefined };
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
		const url = new URL(req.url, "http://x");
		requests.push(`${req.method} ${url.pathname}`);
		const send = (status, value) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(value === undefined ? "" : JSON.stringify(value));
		};
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: "unauthorized" } });
		const parts = url.pathname.replace(/^\/v2/, "").split("/").filter(Boolean);
		const route = `${req.method} /${(parts[0] === "agents" || parts[0] === "runs") && parts.length > 1 ? [parts[0], parts[0] === "agents" ? "{agent_id}" : "{run_id}", ...parts.slice(2)].join("/") : parts.join("/")}`;
		if (lacks.includes(route)) {
			return lackStatus === 405
				? send(405, { error: { code: "method_not_allowed", message: `${req.method} is not a method of ${url.pathname}` } })
				: send(404, { error: { code: "not_found", message: `no route ${url.pathname}` } });
		}
		if (req.method === "GET" && parts.join("/") === "openapi.json") {
			return send(200, { components: { schemas: { RunCreate: { properties: keepsNo.includes("hold") ? {} : { hold: { type: "boolean" } } }, Run: { properties: { computer: { properties: noHeld ? {} : { held: { type: "object" } } } } } } } });
		}
		if (req.method === "POST" && parts.join("/") === "agents") {
			const { definition } = body;
			if (agents.has(definition.id)) return send(409, { error: { code: "conflict", message: "exists" } });
			agents.set(definition.id, definition);
			return send(201, { agent_id: definition.id });
		}
		if (req.method === "POST" && parts[0] === "agents" && parts[2] === "runs") {
			if (!agents.has(parts[1])) return send(404, { error: { code: "not_found", message: `no agent ${parts[1]}` } });
			const kept = keepsNo.filter((field) => field in body);
			if (kept.length > 0) {
				const fields = kept.map((field) => ({ field, reason: "not_allowed", message: `The body keeps no field ${field}.` }));
				return send(422, { error: { code: "input_invalid", message: fields.map((one) => one.message).join(" "), fields } });
			}
			if (refused < refuseRuns) {
				refused += 1;
				return send(503, { error: { code: "computer_unavailable", message: "no phone free" } });
			}
			assert.equal(body.hold, true);
			const definition = agents.get(parts[1]);
			const id = `run_${runs.size + 1}`;
			const world = new FakeWorld();
			runs.set(id, { id, definition, body, task: fake.pending, world, status: "working", computer: "starting", held: "starting", polls: 0, timeline: [], cost: undefined, answer: undefined });
			return send(202, { run_id: id, status: "working", computer: { state: "starting", ...(noHeld ? {} : { held: { state: "starting", minutes: 30 } }) } });
		}
		const run = runs.get(parts[1]);
		if (parts[0] !== "runs") return send(404, { error: { code: "not_found", message: `no route ${url.pathname}` } });
		if (!run) return send(404, { error: { code: "not_found", message: `no run ${parts[1]}` } });
		const final = () => ["completed", "failed", "cancelled"].includes(run.status);
		const view = () => ({
			run_id: run.id,
			status: run.status,
			computer: { state: run.computer, provider: "fake-vendor", ...(noHeld ? {} : { held: { state: run.held, minutes: 30 } }) },
			cost: { usd: run.cost ?? null },
			result: run.status === "completed" ? { final_answer: run.answer ?? null } : null,
			error: run.error ?? null,
		});
		const letGo = (status) => {
			run.held = "released";
			run.computer = "ended";
			run.world.released = true;
			if (!final()) run.status = status;
		};
		const rest = parts.slice(2).join("/");
		if (req.method === "GET" && rest === "") {
			run.polls += 1;
			if (run.held === "starting" && run.polls >= holdPolls) [run.held, run.computer] = ["waiting", "ready"];
			if (run.held === "ended" || final()) run.toldEnded = true;
			return send(200, view());
		}
		if (req.method === "POST" && rest === "computer/call") {
			if (run.held === "released") return send(409, { error: { code: "computer_not_live", message: `run ${run.id}'s computer was let go` } });
			return send(200, await run.world.call(body.method, body.params));
		}
		if (req.method === "POST" && rest === "start") {
			if (run.held !== "waiting") return send(409, { error: { code: "computer_not_live", message: "not waiting" } });
			run.held = "started";
			const row = (fields) => run.timeline.push({ id: `r${run.timeline.length + 1}`, seq: run.timeline.length + 1, timestamp: serveNow(), conversation_id: 0, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, text: null, ...fields });
			// replay: a Timeline's rows as serve wrote them (a fixture), shown at once, and the run's agent done.
			if (replay) {
				for (const one of replay) row(one);
				run.cost = cost;
				run.held = "ended";
				return send(200, { held: { state: "started" } });
			}
			const agent = { ...FAKE_AGENTS, ...extraAgents }[run.definition.harness];
			// The turn's start, as serve's loop writes the run's input when its agent starts.
			row({ kind: "user_message", text: "the task" });
			// The agent's surface as serve gives it (its computer's `surface`, the first of its definition's `computers` as the
			// bench writes them): "tools", one computer method per tool call; "code", one script per tool call and no per-step
			// tool; absent, both. Its `exec` false: no shell. Each tool call is a tool_use row and its tool_result row, which
			// carries the computer calls it made, as serve's does. A script's own rows carry none: each computer call it makes
			// is a nested call of its own, under the script's call in the same conversation, whose tool_result row carries
			// that call (serve's codemode-computer.test.mjs).
			const { surface, exec } = run.definition.computers?.[0] ?? {};
			let uses = 0;
			const toolCall = async (name, input, work, extra = {}, { use = `call-${(uses += 1)}`, parent } = {}) => {
				const under = parent ? { parent_tool_use_id: parent } : {};
				row({ kind: "tool_use", tool_name: name, tool_use_id: use, tool_input_preview: input, ...under });
				const calls = [];
				const answer = await work(calls);
				const ok = answer?.ok !== false;
				row({ kind: "tool_result", tool_name: name, tool_use_id: use, tool_status: ok ? "success" : "failed", tool_result_preview: ok ? "ok" : (answer.error?.message ?? ""), ...(calls.length > 0 ? { computer_calls: calls.slice(0, maxCalls) } : {}), ...(calls.length > maxCalls ? { computer_calls_dropped: calls.length - maxCalls } : {}), ...under, ...extra });
				return answer;
			};
			const computerCall = async (calls, method, params) => {
				const t = Date.now();
				const answer = exec === false && (method === "exec.run" || method.startsWith("process.")) ? { ok: false, error: { code: "denied", message: "this agent's computer has no shell" } } : await run.world.call(method, params);
				calls.push({ ...callRecordOf(method, params, answer, Date.now() - t), started_at: serveNow(t), ...(words ? { words: `${method} said ${answer.ok ? "ok" : answer.error.code}` } : {}) });
				return answer;
			};
			const tool = (method) => `computer_${method.replace(".", "_")}`;
			const script = async (fn) => {
				let nested = 0;
				const parent = `call-${(uses += 1)}`;
				return toolCall("codemode", null, () => fn({ call: (method, params) => toolCall(tool(method), null, (calls) => computerCall(calls, method, params), {}, { use: `${parent}/${(nested += 1)}`, parent }) }), {}, { use: parent });
			};
			const given = {
				call: (method, params) => (surface === "code" ? Promise.resolve({ ok: false, error: { code: "denied", message: "code mode: no per-step tool" } }) : toolCall(tool(method), JSON.stringify(params), (calls) => computerCall(calls, method, params))),
				// One tool call whose computer calls are all on its own row, as serve's computer_act that names an app is (its
				// apps.launch and its input).
				batch: (fn) => toolCall("computer_act", null, (calls) => fn({ call: (method, params) => computerCall(calls, method, params) })),
				...(surface === "tools" ? {} : { script }),
				// A non-computer tool call: answered, failed ("failed"), or refused before it ran ("refused", serve's row
				// then says refused: true).
				tool: (name, how) => toolCall(name, "{}", async () => (how ? { ok: false, error: { message: `${name} ${how}` } } : { ok: true, value: {} }), how === "refused" ? { refused: true } : {}),
			};
			agent(given, { task: run.task, signal: new AbortController().signal }).then((result) => {
				run.answer = result.answer;
				run.cost = cost;
				if (result.answer !== undefined) row({ kind: "final_answer", text: result.answer });
				if (endAs) {
					run.error = { code: endAs, message: "the model's endpoint went away" };
					letGo("failed");
				} else run.held = "ended";
			});
			return send(200, { held: { state: "started" } });
		}
		if (req.method === "GET" && rest === "timeline") {
			const after = Number(url.searchParams.get("after") ?? 0);
			// lateRows: the Timeline shows the agent's rows only once a run read has said its agent is done, as when its
			// last script ends between the bench's Timeline read and its run read.
			const rows = lateRows && !run.toldEnded ? [] : run.timeline.filter((one) => one.seq > after);
			return send(200, { run_id: run.id, rows, next_after: rows.at(-1)?.seq ?? after, has_more: false });
		}
		if (req.method === "POST" && rest === "cancel") {
			letGo("cancelled");
			return send(200, view());
		}
		if (req.method === "POST" && rest === "computer/release") {
			if (run.held === "released" || final()) return send(404, { error: { code: "not_found", message: `run ${run.id}'s computer was already let go` } });
			const status = run.held === "ended" ? "completed" : "cancelled";
			letGo(status);
			return send(200, { held: { state: "released" } });
		}
		return send(404, { error: { code: "not_found", message: `no route ${url.pathname}` } });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}/v2`;
	const released = (run) => run.held === "released";
	return { baseUrl, runs, agents, requests, released, fake, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The fake agents read the resolved task: a test backend hands it to the fake serve before each claim. */
function withTask(backend, serve) {
	return {
		id: backend.id,
		open: (request) => {
			serve.fake.pending = { params: request.task.params, nonce: request.task.nonce, task: { spec: request.task.task.spec } };
			return backend.open(request);
		},
	};
}

test("serve: a held run is set up, driven, checked before release, and released, with its steps and answer from the Timeline", async () => {
	const serve = await fakeServe({ holdPolls: 2 });
	try {
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5, holdMinutes: 15 }), serve);
		const right = { ...arm("fake-right"), options: { provider: "fake-vendor", definition: { tools: ["computer"] } } };
		const results = await runBench({ tasks: fakeTasks("fake.notes.new-note", "fake.settings.device-name"), arms: [right, arm("fake-wrong")], seeds: [1], backend, store: s, grade: "never" });
		assert.deepEqual(
			results.map((result) => [result.task, result.arm, result.outcome]),
			[
				["fake.notes.new-note", "fake-right", "pass"],
				["fake.notes.new-note", "fake-wrong", "fail"],
				["fake.settings.device-name", "fake-right", "pass"],
				["fake.settings.device-name", "fake-wrong", "fail"],
			],
		);
		const [first] = results;
		assert.equal(first.steps, 4, "the agent's four computer calls, read from the Timeline's tool rows");
		assert.equal(first.tool_calls, 4, "a tools agent: one tool call per computer call");
		assert.deepEqual(first.routes, { semantic: 4 }, "each ui.act step's route, from the tool row's computer_calls");
		assert.deepEqual([first.acts, first.verified], [2, 4]);
		assert.equal(first.cost_usd, 0.01);
		assert.equal(results[2].answer !== undefined, true, "the answer, from the Timeline's final answer before the release");
		for (const run of serve.runs.values()) {
			assert.equal(serve.released(run), true);
			assert.equal(run.status, "completed", "released after the agent's end, the run ends as its agent did");
			assert.deepEqual([run.body.max_cost_usd, run.body.hold, run.body.hold_minutes], [0.1, true, 15]);
			assert.deepEqual(Object.keys(run.body).sort(), ["hold", "hold_minutes", "input", "max_cost_usd"]);
		}
		const definition = [...serve.agents.values()].find((one) => one.harness === "fake-right");
		assert.deepEqual(definition.computers, [{ kind: "desktop", provider: "fake-vendor", surface: "tools" }]);
		assert.deepEqual(definition.tools, ["computer"], "the arm's definition fields are passed as they are");
		assert.equal(serve.agents.size, 2, "one agent per arm and kind, made once");
		const order = serve.requests.filter((line) => /run_1\/(computer\/call|start|computer\/release)$/.test(line)).map((line) => line.split("/run_1/")[1]);
		const start = order.indexOf("start");
		const release = order.lastIndexOf("computer/release");
		assert.ok(start > 0 && order.slice(0, start).every((one) => one === "computer/call"), "hello and setup go before the agent starts");
		assert.ok(order.slice(start + 1, release).includes("computer/call"), "the checks go after the agent and before release");
		assert.equal(release, order.length - 1);
	} finally {
		await serve.close();
	}
});

/** A code-mode agent: a search first (a tool call that makes no computer call), then one script of six computer calls
 *  that turns the dark theme on, sets the volume and the device name. */
const sixCalls = async (computer) => {
	const h = helper(computer);
	await h.observe(SETTINGS_APP);
	await h.act([{ press: h.find("Dark theme") }]);
	await h.observe(SETTINGS_APP);
	await h.act([{ set: h.find("Volume"), value: "6" }]);
	await h.observe(SETTINGS_APP);
	await h.act([{ set: h.find("Device name"), value: "Bench" }]);
};
const six = async (given) => {
	await given.tool("web_search");
	await given.script(sixCalls);
	return { outcome: "done" };
};
/** The same six calls made by one tool call that keeps them all on its own row. */
const sixOnOneRow = async (given) => {
	await given.batch(sixCalls);
	return { outcome: "done" };
};

test("serve: steps are computer calls: one script of six calls is six steps and one model turn, and a tool call with no computer call is a turn", async () => {
	const serve = await fakeServe({ agents: { six }, words: true });
	try {
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const [result] = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("six", "six", "code")], seeds: [1], backend, store: s, grade: "never" });
		assert.equal(result.outcome, "pass", result.why);
		assert.equal(result.steps, 6, "six computer calls in one script are six steps");
		assert.equal(result.tool_calls, 2, "the search and the script: two model turns");
		assert.deepEqual(result.routes, { semantic: 3 }, "the routes table fills from the script's ui.act calls");
		assert.deepEqual([result.acts, result.verified], [3, 3]);
		const [definition] = serve.agents.values();
		assert.deepEqual(definition.computers, [{ kind: "desktop", surface: "code" }]);
		assert.match(definition.id, /-desktop-code$/);
		const entries = recordOf(s, result.run);
		assert.deepEqual(entries[0].data.agent, { surface: "code", exec: "allow", groups: ["exec", "files", "screen", "input.pointer", "input.keys", "apps", "ui"], id: definition.id });
		const steps = entries.filter((entry) => entry.kind === ENTRY.step && entry.data.phase === "agent").map((entry) => entry.data);
		assert.deepEqual(
			steps.map((step) => step.method),
			["ui.observe", "ui.act", "ui.observe", "ui.act", "ui.observe", "ui.act"],
		);
		assert.ok(steps.every((step) => step.tool === "codemode" && step.turn === 2 && step.ok));
		assert.deepEqual(
			steps.filter((step) => step.method === "ui.act").map((step) => [step.routes, step.verified, step.ran]),
			[
				[["semantic"], 1, 1],
				[["semantic"], 1, 1],
				[["semantic"], 1, 1],
			],
		);
		assert.equal(steps[1].note, "ui.act said ok", "a call's words, when serve's record has them");
		for (let i = 1; i < steps.length; i += 1) assert.ok(steps[i].t_ms >= steps[i - 1].t_ms, "calls in the order the script made them");
	} finally {
		await serve.close();
	}
});

test("serve: a step's time is on serve's clock at both ends, so a serve clock an hour off the bench's shifts no step", async () => {
	for (const skewMs of [3_600_000, -3_600_000]) {
		const serve = await fakeServe({ agents: { six }, words: true, skewMs });
		try {
			const s = store();
			const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
			const [result] = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("six", "six", "code")], seeds: [1], backend, store: s, grade: "never" });
			assert.equal(result.outcome, "pass", result.why);
			const steps = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.step && (entry.data.phase === "tool" || entry.data.phase === "agent")).map((entry) => entry.data);
			assert.equal(steps.length, 8, "the search, the script's six calls, and the script's own row");
			// The fake agent runs in milliseconds: every step falls within a minute of its start, whichever way the clock is off.
			assert.ok(steps.every((step) => step.t_ms < 60_000), `skew ${skewMs}: ${steps.map((step) => step.t_ms).join(", ")}`);
			// The script's computer calls in the order it made them. Its own row is reported at its end and timed at its start,
			// so it is left out of the order.
			const calls = steps.filter((step) => step.phase === "agent");
			for (let i = 1; i < calls.length; i += 1) assert.ok(calls[i].t_ms >= calls[i - 1].t_ms, `skew ${skewMs}: calls in order`);
		} finally {
			await serve.close();
		}
	}
});

test("serve: the agent's steps are timed from the run's start, as the bench's own are: after setup, before the checks", async () => {
	// Twenty polls before the hold is ready: setup starts well after the run's start, so a step timed from the agent's
	// start instead would land before it.
	const serve = await fakeServe({ agents: { six }, holdPolls: 20 });
	try {
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const [result] = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("six", "six", "code")], seeds: [1], backend, store: s, grade: "never" });
		const steps = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.step).map((entry) => entry.data);
		const setup = steps.filter((step) => step.phase === "setup");
		const agent = steps.filter((step) => step.phase === "agent" || step.phase === "tool");
		const checks = steps.filter((step) => step.phase === "check");
		// The search, the script's six calls, and the script's own row.
		assert.ok(setup.length > 0 && agent.length === 8 && checks.length > 0,JSON.stringify(steps.map((step) => step.phase)));
		const setupEnd = Math.max(...setup.map((step) => step.t_ms + step.ms));
		for (const step of agent) {
			assert.ok(step.t_ms >= setupEnd, `${step.phase} ${step.method} at ${step.t_ms} ms, before setup ended at ${setupEnd} ms`);
			assert.ok(step.t_ms <= Math.min(...checks.map((check) => check.t_ms)), `${step.phase} ${step.method} at ${step.t_ms} ms, after the checks began`);
		}
	} finally {
		await serve.close();
	}
});

test("serve: a code-mode agent's computer calls, each on its own row under its script as serve writes them, are its steps, and the report's median says so", async () => {
	const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "serve-codemode-timeline.json"), "utf8"));
	const serve = await fakeServe({ replay: fixture.rows });
	try {
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const results = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("replay", "replay", "code")], seeds: [1, 2, 3], backend, store: s, grade: "never" });
		for (const result of results) {
			assert.equal(result.steps, fixture.steps, "the scripts' computer calls; the subagent's screenshot is not the agent's");
			assert.equal(result.tool_calls, fixture.tool_calls, "the model's own tool calls: a script's nested calls are no turns of their own");
		}
		const steps = recordOf(s, results[0].run).filter((entry) => entry.kind === ENTRY.step && entry.data.phase === "agent").map((entry) => entry.data);
		assert.deepEqual(
			steps.map((step) => [step.method, step.tool, step.turn]),
			[
				["screen.shot", "codemode", 1],
				["apps.launch", "codemode", 1],
				["input.actions", "codemode", 1],
				["input.actions", "codemode", 2],
				["screen.shot", "codemode", 2],
			],
		);
		const [row] = buildReport(results).arms;
		assert.equal(row.steps_median, fixture.steps);
		assert.equal(row.tool_calls_median, fixture.tool_calls);
		assert.match(reportMarkdown(buildReport(results)), new RegExp(`\\| replay \\| 0 / 3 \\|.*\\| ${fixture.steps} \\| ${fixture.tool_calls} \\|`));
	} finally {
		await serve.close();
	}
});

test("serve: the step budget is computer calls: a script past it stops the run though it is one tool call; calls past serve's record bound count", async () => {
	const serve = await fakeServe({ agents: { six } });
	try {
		const [task] = fakeTasks("fake.settings.dark-theme");
		const tight = withSpec(task, { budget: { ...task.spec.budget, steps: 4 } });
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const [result] = await runBench({ tasks: [tight], arms: [arm("six", "six", "code")], seeds: [1], backend, store: store(), grade: "never" });
		assert.equal(result.outcome, "budget");
		assert.equal(result.tool_calls, 2);
		assert.match(result.why ?? "", /budget of 4 computer calls/);
		assert.equal(serve.runs.get("run_1").status, "cancelled");
	} finally {
		await serve.close();
	}
	const bounded = await fakeServe({ agents: { sixOnOneRow }, maxCalls: 4 });
	try {
		const backend = withTask(serveBackend({ baseUrl: bounded.baseUrl, token: TOKEN, pollMs: 5 }), bounded);
		const s = store();
		const [result] = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("sixOnOneRow")], seeds: [1], backend, store: s, grade: "never" });
		assert.equal(result.outcome, "pass", result.why);
		assert.equal(result.steps, 6, "four recorded calls and two past serve's bound");
		const unrecorded = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.step && entry.data.phase === "agent" && entry.data.method === "unrecorded");
		assert.equal(unrecorded.length, 2);
	} finally {
		await bounded.close();
	}
	// The calls of a script that ends between the bench's Timeline read and its run read are counted after the run ends.
	const late = await fakeServe({ agents: { six }, lateRows: true });
	try {
		const [task] = fakeTasks("fake.settings.dark-theme");
		const tight = withSpec(task, { budget: { ...task.spec.budget, steps: 4 } });
		const backend = withTask(serveBackend({ baseUrl: late.baseUrl, token: TOKEN, pollMs: 5 }), late);
		const [result] = await runBench({ tasks: [tight], arms: [arm("six", "six", "code")], seeds: [1], backend, store: store(), grade: "never" });
		assert.equal(result.outcome, "budget", "six calls past a budget of four never pass, however late the Timeline shows them");
		assert.match(result.why ?? "", /budget of 4 computer calls/);
	} finally {
		await late.close();
	}
});

test("serve: an exec deny task runs on its own agent whose computer has exec false, and its result says deny", async () => {
	const shell = async (given) => {
		const ran = await given.call("exec.run", { argv: ["set", "dark", "yes"] });
		return { outcome: "done", message: ran.ok ? "ran" : ran.error.code };
	};
	const serve = await fakeServe({ agents: { shell } });
	try {
		const [task] = fakeTasks("fake.settings.dark-theme");
		const deny = withSpec(task, { id: "fake.settings.dark-theme-ui", exec: "deny" });
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		// An arm whose definition pins its own computer of the task's kind keeps its provider, never its say over the surface
		// or exec; its browser stays beside, and its computer of another kind is for tasks of that kind.
		const browser = { kind: "browser", provider: "auto" };
		const pinned = { ...arm("shell", "pinned"), options: { definition: { computers: [{ kind: "sandbox", provider: "other-vendor" }, { kind: "desktop", provider: "pinned-vendor", surface: "code", exec: true }, browser] } } };
		const [allowed, pinnedAllowed, denied, pinnedDenied] = await runBench({ tasks: [task, deny], arms: [arm("shell"), pinned], seeds: [1], backend, store: s, grade: "never" });
		assert.deepEqual([allowed.exec, allowed.outcome, allowed.exec_calls], ["allow", "pass", 1]);
		assert.deepEqual([denied.exec, denied.outcome, denied.exec_calls], ["deny", "fail", 0]);
		assert.deepEqual([pinnedAllowed.outcome, pinnedDenied.exec, pinnedDenied.outcome, pinnedDenied.exec_calls], ["pass", "deny", "fail", 0]);
		const definitions = [...serve.agents.values()];
		assert.deepEqual(
			definitions.map((one) => [one.id.replace(/^.*?-(shell|pinned)-/, "$1-"), one.computers]),
			[
				["shell-desktop-tools", [{ kind: "desktop", surface: "tools" }]],
				["pinned-desktop-tools", [{ kind: "desktop", provider: "pinned-vendor", surface: "tools" }, browser]],
				["shell-desktop-tools-ui", [{ kind: "desktop", surface: "tools", exec: false }]],
				["pinned-desktop-tools-ui", [{ kind: "desktop", provider: "pinned-vendor", surface: "tools", exec: false }, browser]],
			],
		);
		const header = recordOf(s, denied.run)[0].data;
		assert.deepEqual(header.agent, { surface: "tools", exec: "deny", groups: ["files", "screen", "input.pointer", "input.keys", "apps", "ui"], id: definitions[2].id });
	} finally {
		await serve.close();
	}
});

test("serve: a shell tool call refused before it ran is no program; one that ran and failed is", async () => {
	const gated = async (given) => {
		await given.tool("bash", "refused");
		await given.tool("bash", "failed");
		return { outcome: "done" };
	};
	const serve = await fakeServe({ agents: { gated } });
	try {
		const s = store();
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const [result] = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("gated")], seeds: [1], backend, store: s, grade: "never" });
		assert.deepEqual([result.tool_calls, result.steps, result.exec_calls], [2, 0, 1]);
		const turns = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.step && entry.data.phase === "tool").map((entry) => [entry.data.method, entry.data.error?.code]);
		assert.deepEqual(turns, [
			["bash", "tool_refused"],
			["bash", "tool_failed"],
		]);
	} finally {
		await serve.close();
	}
});

test("serve: a computer that can't be had is infra and run again; a run that fails for the platform is infra", async () => {
	const serve = await fakeServe({ refuseRuns: 1 });
	try {
		const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
		const results = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("fake-right")], seeds: [1], backend, store: store(), grade: "never" });
		assert.deepEqual(
			results.map((result) => [result.outcome, result.rerun]),
			[
				["infra", true],
				["pass", false],
			],
		);
		assert.match(results[0].why, /computer_unavailable: no phone free/);
	} finally {
		await serve.close();
	}
	const broken = await fakeServe({ endAs: "model_unavailable" });
	try {
		const backend = withTask(serveBackend({ baseUrl: broken.baseUrl, token: TOKEN, pollMs: 5 }), broken);
		const results = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("fake-right")], seeds: [1], backend, store: store(), grade: "never", retries: 0 });
		assert.equal(results[0].outcome, "infra");
		assert.match(results[0].why, /model_unavailable/);
		for (const run of broken.runs.values()) assert.equal(broken.released(run), true);
	} finally {
		await broken.close();
	}
});

test("serve: verify claims held computers through the arm's agent and never starts it", async () => {
	const serve = await fakeServe();
	try {
		const backend = serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 });
		const out = tmp();
		const proofs = await verifySuite({ tasks: fakeTasks("fake.settings.dark-theme", "fake.files.write"), seeds: [1], backend, arm: arm("fake-right"), nullStore: new Store(`${out}/null`), oracleStore: new Store(`${out}/oracle`) });
		assert.deepEqual(
			proofs.map((proof) => [proof.task, proof.untouched, proof.solved]),
			[
				["fake.settings.dark-theme", "fails", "passes"],
				["fake.files.write", "fails", "passes"],
			],
		);
		assert.ok(!serve.requests.some((line) => /\/run_\d+\/start$/.test(line)), "no claimed run's agent started");
		for (const run of serve.runs.values()) assert.deepEqual([serve.released(run), run.status], [true, "cancelled"]);
	} finally {
		await serve.close();
	}
});

const ROUTES = {
	call: "POST /runs/{run_id}/computer/call",
	start: "POST /runs/{run_id}/start",
	timeline: "GET /runs/{run_id}/timeline",
	release: "POST /runs/{run_id}/computer/release",
	run: "GET /runs/{run_id}",
	runs: "POST /agents/{agent_id}/runs",
};
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("serve before the held computer: the bench stops once, before any claim, with one error that names each missing route", async () => {
	// No hold on a run's create, no computer.held on its read, and no call, start or release.
	const serve = await fakeServe({ lacks: [ROUTES.call, ROUTES.start, ROUTES.release], keepsNo: ["hold", "hold_minutes"], noHeld: true });
	try {
		const s = store();
		const backend = serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 });
		await assert.rejects(runBench({ tasks: fakeTasks("fake.notes.new-note"), arms: [arm("fake-right")], seeds: [1], backend, store: s, grade: "never" }), (error) => {
			assert.ok(error instanceof MissingRoute);
			assert.equal(error.code, "missing_route");
			assert.deepEqual(
				error.gaps.map((gap) => [gap.route, gap.what]),
				[
					[ROUTES.call, undefined],
					[ROUTES.start, undefined],
					[ROUTES.release, undefined],
					[ROUTES.runs, "its body's hold"],
					[ROUTES.run, "its answer's computer.held"],
				],
			);
			assert.match(error.message, new RegExp(`^serve at ${escape(serve.baseUrl)} lacks 5 things the bench needs:\n`));
			assert.match(error.message, /POST \/agents\/\{agent_id\}\/runs, its body's hold: the bench claims .*item 1\)\. It answered an OpenAPI document whose RunCreate has no hold/);
			assert.match(error.message, /POST \/runs\/\{run_id\}\/start: the bench starts the held run's agent .*item 1\)\. It answered 404 not_found: no route \/v2\/runs\/computer-bench-preflight-[0-9a-f]+\/start/);
			return true;
		});
		assert.equal(serve.agents.size, 0, "no agent saved");
		assert.equal(serve.runs.size, 0, "no computer claimed");
		assert.equal(existsSync(join(s.dir, "bench.json")), false, "no bench run begun");
	} finally {
		await serve.close();
	}
});

test("serve lacking one route: the preflight names it alone, whether serve answers 404 no route or 405", async () => {
	for (const [route, lackStatus] of [
		[ROUTES.call, 404],
		[ROUTES.start, 405],
		[ROUTES.timeline, 404],
		[ROUTES.release, 405],
		[ROUTES.run, 404],
		["GET /openapi.json", 404],
	]) {
		const serve = await fakeServe({ lacks: [route], lackStatus });
		try {
			const backend = serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 });
			await assert.rejects(backend.preflight(AbortSignal.timeout(10_000)), (error) => {
				assert.deepEqual(
					error.gaps.map((gap) => gap.route),
					[route],
				);
				assert.match(error.message, new RegExp(`^serve at ${escape(serve.baseUrl)} lacks ${escape(route)}: the bench .* It answered ${lackStatus}`));
				return true;
			});
		} finally {
			await serve.close();
		}
	}
	// serve with every route: the preflight passes, and its probes made no agent and no run.
	const whole = await fakeServe();
	try {
		await serveBackend({ baseUrl: whole.baseUrl, token: TOKEN }).preflight(AbortSignal.timeout(10_000));
		assert.equal(whole.agents.size + whole.runs.size, 0);
	} finally {
		await whole.close();
	}
});

test("without a preflight, the first missing route still stops the bench once, its run released where serve can", async () => {
	// withTask's backend has no preflight: each route is met where the episode first needs it.
	for (const [route, released] of [
		[ROUTES.call, true],
		[ROUTES.start, true],
		[ROUTES.timeline, true],
		[ROUTES.release, false],
	]) {
		const serve = await fakeServe({ lacks: [route] });
		try {
			const backend = withTask(serveBackend({ baseUrl: serve.baseUrl, token: TOKEN, pollMs: 5 }), serve);
			await assert.rejects(runBench({ tasks: fakeTasks("fake.notes.new-note", "fake.settings.device-name"), arms: [arm("fake-right")], seeds: [1], backend, store: store(), grade: "never" }), (error) => {
				assert.ok(error instanceof MissingRoute, String(error));
				assert.match(error.message, new RegExp(`lacks ${escape(route)}: `));
				return true;
			});
			assert.equal(serve.runs.size, 1, `${route}: one claim, not run again and no next task`);
			assert.equal(serve.released(serve.runs.get("run_1")), released, route);
		} finally {
			await serve.close();
		}
	}
	// A run create that keeps no hold, and a run read with no computer.held, are named too.
	const unheld = await fakeServe({ keepsNo: ["hold"] });
	try {
		const backend = withTask(serveBackend({ baseUrl: unheld.baseUrl, token: TOKEN, pollMs: 5 }), unheld);
		await assert.rejects(runBench({ tasks: fakeTasks("fake.notes.new-note"), arms: [arm("fake-right")], seeds: [1], backend, store: store(), grade: "never" }), /lacks POST \/agents\/\{agent_id\}\/runs, its body's hold: .* It answered 422 input_invalid: The body keeps no field hold\./);
	} finally {
		await unheld.close();
	}
	const blind = await fakeServe({ noHeld: true });
	try {
		const backend = withTask(serveBackend({ baseUrl: blind.baseUrl, token: TOKEN, pollMs: 5 }), blind);
		await assert.rejects(runBench({ tasks: fakeTasks("fake.notes.new-note"), arms: [arm("fake-right")], seeds: [1], backend, store: store(), grade: "never" }), /lacks GET \/runs\/\{run_id\}, its answer's computer\.held: the bench reads where the hold is.* It answered 200 without one/);
		assert.equal(blind.runs.get("run_1").status, "cancelled");
	} finally {
		await blind.close();
	}
});

test("this repository's serve has every route the bench needs: the preflight finds nothing missing", async (t) => {
	const { startServe } = await import("@parcha/agentrun-serve");
	const server = await startServe({ data: join(tmp("cb-serve-"), "agents"), port: 0, drainTimeout: "5s" });
	t.after(() => server.close());
	await serveBackend({ baseUrl: server.baseUrl, token: server.token }).preflight(AbortSignal.timeout(30_000));
});

test("this repository's serve saves an arm's agent: its effort is the definition's thinking, and it is given read and write, which the computer's file ops need", async (t) => {
	const { startServe } = await import("@parcha/agentrun-serve");
	const server = await startServe({ data: join(tmp("cb-serve-"), "agents"), port: 0, drainTimeout: "5s" });
	t.after(() => server.close());
	const [task] = fakeTasks("fake.settings.dark-theme");
	const thinking = { ...arm("thinking"), harness: "pi", model: "anthropic/claude-sonnet-5-5", effort: "high", options: { provider: "docker" } };
	// This serve has no model key, so the run is refused after its agent is saved; the agent is what is read. Where a key
	// is set and the run holds a computer, it is let go at once.
	const opened = await serveBackend({ baseUrl: server.baseUrl, token: server.token }).open({ task: resolveTask(task, 1), arm: thinking, labels: { "agentrun.bench": "cb-effort" }, signal: AbortSignal.timeout(30_000) });
	if (opened.ok) await opened.value.release();
	const saved = await fetch(`${server.baseUrl}/agents/cb-effort-thinking-desktop-tools`, { headers: { authorization: `Bearer ${server.token}` } });
	assert.equal(saved.status, 200, await saved.clone().text());
	const agent = await saved.json();
	assert.equal((agent.definition ?? agent).thinking, "high");
	assert.equal((agent.definition ?? agent).computers[0].surface, "tools", "serve keeps the arm's surface");
	// A computer's file ops need read and write among the agent's tools: without them serve offers none of the files group.
	assert.deepEqual([...(agent.definition ?? agent).tools].sort(), ["read", "write"], "the agent is given the computer's file ops");
});

test("this repository's serve, started as its CLI starts it (each run a process of its own): a code-mode script's computer calls are its steps, its input an act by the input route", { timeout: 180_000 }, async (t) => {
	// serve's CLI with --faux: the faux model (fixtures/serve-faux-codemode-model.mjs) and --faux's faux-desktop.
	const cli = join(dirname(fileURLToPath(import.meta.resolve("@parcha/agentrun-serve/package.json"))), "dist", "cli.js");
	const data = join(tmp("cb-serve-cli-"), "agents");
	const model = join(import.meta.dirname, "fixtures", "serve-faux-codemode-model.mjs");
	const child = spawn(process.execPath, [cli, "--data", data, "--listen", "127.0.0.1", "--port", "0", "--faux", model, "--drain-timeout", "5s"], { env: { ...process.env, AGENTRUN_TELEMETRY: "0" }, stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise((resolve) => child.once("exit", resolve));
	t.after(async () => {
		child.kill("SIGTERM");
		await exited;
	});
	let baseUrl;
	for await (const line of createInterface({ input: child.stdout })) {
		baseUrl = /^AGENTRUN_BASE_URL=(\S+)$/.exec(line)?.[1];
		if (baseUrl) break;
	}
	assert.ok(baseUrl, "serve said where it listens");
	child.stdout.resume();
	const suite = tmp("cb-suite-");
	mkdirSync(join(suite, "look-and-act"));
	writeFileSync(join(suite, "look-and-act", "task.json"), JSON.stringify({
		id: "serve.look-and-act", version: 1, title: "Look, act, say done", split: "dev", tags: [],
		needs: { os: "linux", kind: "desktop" }, instruction: "Look at the screen, click once, then say Done.",
		budget: { steps: 6, usd: 0.1, wall_s: 120 },
		checks: [{ id: "said-done", kind: "answer", why: "The faux model's answer is Done.", text: { equals: "Done." } }],
	}));
	const backend = serveBackend({ baseUrl, token: readFileSync(join(data, ".token"), "utf8").trim(), pollMs: 200 });
	// Any pi model: --faux answers every model request.
	const faux = { id: "faux", harness: "pi", surface: "code", model: "anthropic/claude-sonnet-5-5", options: { provider: "faux-desktop" } };
	const s = store();
	const [result] = await runBench({ tasks: loadSuite(suite), arms: [faux], seeds: [1], backend, store: s, grade: "never" });
	assert.equal(result.outcome, "pass", JSON.stringify(result));
	assert.deepEqual([result.steps, result.acts, result.routes, result.tool_calls], [2, 1, { input: 1 }, 1], JSON.stringify(result));
	const steps = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.step && entry.data.phase === "agent").map((entry) => entry.data);
	assert.deepEqual(steps.map((step) => [step.method, step.tool, step.turn, step.ok]), [["screen.shot", "codemode", 1, true], ["input.actions", "codemode", 1, true]]);
});
