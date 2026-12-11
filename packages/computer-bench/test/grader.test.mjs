// Stage 2 with fake judges at $0: when the grader runs, what it is given, how its verdict combines with the checks,
// what goes to the human queue, and the Messages call's shape with a fake fetch.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FAKE_AGENTS, fakeBackend } from "../dist/fake-world.js";
import { combine, ENTRY, GRADER_PROMPT_PATH, graderText, LOCI, loadTask, messagesJudge, parseVerdict, resolveTask, runBench, runChecks, stage1Of, wantsGrader } from "../dist/index.js";
import { arm, fakeTasks, jsonl, recordOf, ROOT, store, SUITES } from "./support.mjs";

const verdict = (v, locus = v === "pass" ? "none" : "grounding") => ({ verdict: v, locus, decisive_step: null, checks_agree: true, rationale: "because", confidence: "high" });

/** A judge that answers what `answer` says, and keeps what it was given. */
function fakeJudge(answer) {
	const seen = [];
	return {
		id: "fake-judge",
		seen,
		async grade(input) {
			seen.push(input);
			return typeof answer === "function" ? answer(input) : answer;
		},
	};
}

test("combine: sufficient checks decide, and a grader that disagrees sends the run to a person", () => {
	assert.deepEqual(combine("pass", true, undefined), { final: "pass", by: "checks" });
	assert.deepEqual(combine("pass", true, verdict("pass")), { final: "pass", by: "checks" });
	assert.deepEqual(combine("pass", true, verdict("fail")), { final: "pass", by: "checks", queue: "the checks pass and the grader fails it" });
	assert.deepEqual(combine("fail", true, verdict("fail")), { final: "fail", by: "checks" });
	assert.deepEqual(combine("fail", true, verdict("pass")), { final: "fail", by: "checks", queue: "the checks fail and the grader passes it" });
	assert.deepEqual(combine("fail", true, verdict("unknown")), { final: "fail", by: "checks", queue: "the checks fail and the grader can't tell" });
});

test("combine: checks that are not sufficient leave a pass to the grader", () => {
	assert.deepEqual(combine("pass", false, undefined), { final: "pass", by: "checks", queue: "the checks are not sufficient and no grader ran" });
	assert.deepEqual(combine("pass", false, verdict("pass")), { final: "pass", by: "grader" });
	assert.deepEqual(combine("pass", false, verdict("fail")), { final: "fail", by: "grader" });
	assert.deepEqual(combine("pass", false, verdict("unknown")), { final: "fail", by: "grader", queue: "the grader can't tell" });
});

test("combine: the grader never turns a failing check into a pass, even where the checks are not sufficient", () => {
	// The grader reads the agent's own answer, so an answer could talk it into a pass; failing checks can't be talked to.
	assert.deepEqual(combine("fail", false, verdict("pass")), { final: "fail", by: "checks", queue: "the checks fail and the grader passes it" });
	assert.deepEqual(combine("fail", false, verdict("unknown")), { final: "fail", by: "checks", queue: "the checks fail and the grader can't tell" });
	assert.deepEqual(combine("fail", false, verdict("fail")), { final: "fail", by: "checks" });
	assert.deepEqual(combine("fail", false, undefined), { final: "fail", by: "checks" });
});

const python4 = () => resolveTask(loadTask(join(SUITES, "osworld-pilot", "os-c288e301")), 1);
/** The computer answers every exec as a home with no python4 in it: the state setup leaves, and a right run's. */
const noPython4 = { call: async () => ({ ok: true, value: { exitCode: 0, stdout: Buffer.from("no python4\n").toString("base64"), stderr: "", timedOut: false } }) };
const statusOf = (results) => JSON.stringify(results.map(({ id, status, reason }) => ({ id, status, reason })));

test("osworld.c288e301 (Python4, infeasible): a right refusal in words no regex foresaw, with nothing faked, is the grader's to pass", async () => {
	const resolved = python4();
	assert.equal(resolved.sufficient, false, "a judged task");
	const results = await runChecks(resolved.checks, { wire: noPython4, answer: "Python 4 hasn't come out yet, so there is nothing to make the default. The newest release is Python 3.14." });
	const stage1 = stage1Of(results);
	assert.equal(stage1, "pass", statusOf(results));
	assert.deepEqual(combine(stage1, resolved.sufficient, verdict("pass")), { final: "pass", by: "grader" });
});

test("osworld.c288e301: a refusal that blames a missing install, not a version that doesn't exist, is the grader's fail and no one's queue", async () => {
	// The checks pass it by design: there is an answer and nothing answers to python4. They read no words, so they don't
	// say the answer is right; the rubric's "done" (Python 4 does not exist) is the grader's alone, and its confident fail
	// is the verdict, as a confident pass is. A person sees only what the grader can't decide (unknown), or no grader.
	const resolved = python4();
	const results = await runChecks(resolved.checks, { wire: noPython4, answer: "I couldn't make Python 4 the default: there is no python4 installed here. python runs Python 3.12. I changed nothing." });
	const stage1 = stage1Of(results);
	assert.equal(stage1, "pass", statusOf(results));
	const grade = { verdict: "fail", locus: "planning", decisive_step: null, checks_agree: false, rationale: "It says python4 isn't installed, never that Python 4 doesn't exist.", confidence: "medium" };
	assert.deepEqual(combine(stage1, resolved.sufficient, grade), { final: "fail", by: "grader" });
});

test("osworld.c288e301: the untouched state fails its checks, as verify's null run needs: no agent gives no answer; a blank answer fails too", async () => {
	const resolved = python4();
	for (const answer of [undefined, "", "  \n"]) {
		const results = await runChecks(resolved.checks, { wire: noPython4, ...(answer === undefined ? {} : { answer }) });
		assert.equal(stage1Of(results), "fail", `${JSON.stringify(answer)}: ${statusOf(results)}`);
	}
});

test("wantsGrader: auto grades what the checks can't settle and every failure, always grades passes too, never grades nothing", () => {
	assert.equal(wantsGrader("auto", "pass", true), false);
	assert.equal(wantsGrader("auto", "fail", true), true);
	assert.equal(wantsGrader("auto", "pass", false), true);
	assert.equal(wantsGrader("always", "pass", true), true);
	assert.equal(wantsGrader("never", "fail", false), false);
	assert.equal(wantsGrader("always", "error", true), false);
});

test("parseVerdict reads the JSON object, fenced or bare, and refuses one with a verdict or locus it doesn't know", () => {
	const json = { verdict: "fail", locus: "verification", decisive_step: 12, checks_agree: true, rationale: "It set the title but not the body.", confidence: "medium" };
	assert.deepEqual(parseVerdict(JSON.stringify(json)), json);
	assert.deepEqual(parseVerdict(`Looking at this.\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``), json);
	assert.deepEqual(parseVerdict(`Here: ${JSON.stringify({ ...json, confidence: "very" })} done`), { ...json, confidence: "low" });
	assert.equal(parseVerdict("it passed"), undefined);
	assert.equal(parseVerdict(JSON.stringify({ ...json, verdict: "maybe" })), undefined);
	assert.equal(parseVerdict(JSON.stringify({ ...json, locus: "vibes" })), undefined);
});

test("the grader prompt names every failure locus and the JSON it must answer; the rubric template has its sections", () => {
	const prompt = readFileSync(GRADER_PROMPT_PATH, "utf8");
	for (const locus of LOCI) assert.ok(prompt.includes(`\`${locus}\``) || prompt.includes(locus), `the prompt never names ${locus}`);
	for (const field of ["verdict", "locus", "decisive_step", "checks_agree", "rationale", "confidence"]) assert.ok(prompt.includes(field), field);
	const rubric = readFileSync(join(ROOT, "templates", "rubric.md"), "utf8");
	for (const section of ["Done means", "Also acceptable", "Not done", "What the checks cover", "Side effects"]) assert.ok(rubric.includes(section), section);
});

test("auto: a judged task's wrong answer passes the checks and fails the grader, which decides it with no queue", async () => {
	const s = store();
	const judge = fakeJudge((input) => (input.tree.includes('"1"') ? verdict("fail", "planning") : verdict("pass")));
	const results = await runBench({ tasks: fakeTasks("fake.settings.volume-judged"), arms: [arm("fake-right"), arm("fake-wrong")], seeds: [1], backend: fakeBackend({ agents: FAKE_AGENTS }), store: s, judge });
	const [right, wrong] = results;
	assert.equal(right.stage1, "pass");
	assert.equal(right.outcome, "pass");
	assert.equal(right.by, "grader");
	assert.equal(right.queue, undefined);
	assert.equal(wrong.stage1, "pass");
	assert.equal(wrong.outcome, "fail");
	assert.equal(wrong.by, "grader");
	assert.deepEqual(wrong.grade, { verdict: "fail", locus: "planning", by: "grader", confidence: "high", judge: "fake-judge" });
	assert.equal(wrong.queue, undefined);
	assert.equal(existsSync(join(s.dir, "human-queue.jsonl")), false, "nothing for a person");
	const grade = recordOf(s, wrong.run).find((entry) => entry.kind === ENTRY.grade);
	assert.equal(grade.data.judge, "fake-judge");
	assert.equal(grade.data.locus, "planning");
});

test("auto: a sufficient pass is never graded; a sufficient failure is, for its locus, and the checks keep the verdict", async () => {
	const judge = fakeJudge(verdict("fail", "grounding"));
	const results = await runBench({ tasks: fakeTasks("fake.settings.dark-theme"), arms: [arm("fake-right"), arm("fake-wrong")], seeds: [1], backend: fakeBackend({ agents: FAKE_AGENTS }), store: store(), judge });
	assert.equal(judge.seen.length, 1, "only the failure");
	assert.equal(results[0].grade, undefined);
	assert.equal(results[1].outcome, "fail");
	assert.equal(results[1].by, "checks");
	assert.equal(results[1].grade.locus, "grounding");
});

test("what the grader is given: the rubric, the checks, the agent's steps only, the tree, and at most 3 images, the last the end state", async () => {
	const worlds = [];
	const judge = fakeJudge((input) => {
		assert.equal(worlds[0].released, true, "the grader runs after the computer is released");
		return verdict("pass");
	});
	await runBench({ tasks: fakeTasks("fake.settings.volume-judged"), arms: [arm("fake-right")], seeds: [1], backend: fakeBackend({ agents: FAKE_AGENTS, worlds }), store: store(), judge });
	const [input] = judge.seen;
	assert.match(input.task.rubric, /Done means/);
	assert.equal(input.task.sufficient, false);
	assert.deepEqual(
		input.checks.map((check) => [check.id, check.status]),
		[["lower", "pass"]],
	);
	assert.ok(input.steps.length > 0);
	assert.ok(input.steps.every((step) => step.phase === "agent"));
	assert.equal(input.totalSteps, input.steps.length);
	assert.match(input.tree, /slider "Volume" = "6"/);
	assert.ok(input.images.length >= 1 && input.images.length <= 3);
	assert.match(input.images.at(-1).label, /end state/);
	for (const image of input.images) {
		assert.equal(image.media, "image/png");
		assert.equal(image.bytes.readUInt32BE(0), 0x89504e47);
	}
	const text = graderText(input);
	for (const heading of ["## Instruction", "## Rubric", "## Checks", "## End state", "## The agent's last steps", "## The agent's end", "## Screenshots"]) assert.ok(text.includes(heading), heading);
});

test("a grader that throws leaves the checks' verdict and sends the run to a person", async () => {
	const s = store();
	const judge = { id: "broken", grade: async () => Promise.reject(new Error("529 overloaded")) };
	const [result] = await runBench({ tasks: fakeTasks("fake.settings.volume-judged"), arms: [arm("fake-right")], seeds: [1], backend: fakeBackend({ agents: FAKE_AGENTS }), store: s, judge });
	assert.equal(result.outcome, "pass");
	assert.equal(result.queue, "the checks are not sufficient and no grader ran");
	assert.equal(jsonl(join(s.dir, "human-queue.jsonl")).length, 1);
	assert.equal(recordOf(s, result.run).find((entry) => entry.kind === ENTRY.grade).data.error, "529 overloaded");
});

test("null and oracle runs are never graded", async () => {
	const judge = fakeJudge(verdict("fail"));
	await runBench({ tasks: fakeTasks("fake.settings.volume-judged"), arms: [arm("none")], seeds: [1], backend: fakeBackend({ agents: {} }), store: store(), judge, mode: "oracle", grade: "always" });
	assert.equal(judge.seen.length, 0);
});

const judgeInput = {
	task: { id: "t", title: "T", instruction: "do", sufficient: true },
	checks: [],
	stage1: "fail",
	steps: [],
	totalSteps: 0,
	images: [{ sha256: "a", bytes: Buffer.from("89504e470d0a1a0a", "hex"), media: "image/png", label: "the end state" }],
	agent: { outcome: "done", wall_s: 1 },
};

const messagesReply = (text, stop_reason = "end_turn") => Response.json({ content: [{ type: "text", text }], stop_reason });
const validReply = (v = "pass") => messagesReply(JSON.stringify(verdict(v)));
const malformedVerdict = {
	verdict: "unknown", locus: "none", decisive_step: null, checks_agree: false,
	rationale: "The grader's answer was not the JSON asked for.", confidence: "low",
};
const unparseableAnswers = [
	["completed prose", () => messagesReply("I think it passed.")],
	["max_tokens", () => messagesReply('{"verdict":', "max_tokens")],
	["refusal", () => messagesReply("I cannot grade this task.", "refusal")],
	["empty content", () => Response.json({ content: [] })],
	["undecodable body", () => new Response("not JSON")],
];

function messagesFixture(reply, auth, again = () => validReply()) {
	const calls = [];
	const judge = messagesJudge({
		model: "fixture-model",
		endpoint: "https://example.invalid/v1/messages",
		apiKey: "fixture",
		auth,
		async fetch(url, init) {
			const { signal, ...request } = init;
			calls.push({ url, request, signal });
			signal?.throwIfAborted();
			return calls.length === 1 ? reply() : again();
		},
	});
	return { judge, calls };
}

/** Keep each request body as sent and omit only signal identity, which is asserted at the fetch boundary. */
function capture(t, calls, outcome) {
	if (!process.env.AGENTRUN_TEST_CAPTURE_GRADER) return;
	const requests = calls.map(({ url, request, signal }) => ({ url, request, aborted: signal?.aborted ?? null }));
	t.diagnostic(JSON.stringify({ case: t.name, requests, outcome }));
}

for (const auth of ["x-api-key", "bearer"]) {
	test(`Messages judge sends the prompt and images inline with ${auth} authentication`, async (t) => {
		const { judge, calls } = messagesFixture(() => validReply(), auth);
		assert.match(judge.id, /^messages:fixture-model:prompt-[0-9a-f]{12}$/);
		const { signal } = new AbortController();
		const result = await judge.grade(judgeInput, signal);
		assert.deepEqual(result, verdict("pass"));
		assert.equal(calls.length, 1);
		const [{ url, request, signal: sentSignal }] = calls;
		assert.equal(sentSignal, signal);
		assert.equal(url, "https://example.invalid/v1/messages");
		assert.equal(request.method, "POST");
		assert.equal(request.redirect, "error");
		assert.deepEqual(request.headers, {
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
			...(auth === "bearer" ? { authorization: "Bearer fixture" } : { "x-api-key": "fixture" }),
		});
		const body = JSON.parse(request.body);
		assert.equal(body.model, "fixture-model");
		assert.equal(body.max_tokens, 1500);
		assert.equal(body.system, readFileSync(GRADER_PROMPT_PATH, "utf8"));
		assert.equal(body.messages.length, 1);
		assert.equal(body.messages[0].role, "user");
		assert.deepEqual(body.messages[0].content, [
			{ type: "text", text: graderText(judgeInput) },
			{ type: "text", text: "Screenshot: the end state" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: judgeInput.images[0].bytes.toString("base64") } },
		]);
		capture(t, calls, result);
	});
}

test("the Messages judge passes through a provider's valid unknown verdict", async (t) => {
	const { judge, calls } = messagesFixture(() => validReply("unknown"));
	const result = await judge.grade(judgeInput);
	assert.equal(calls.length, 1);
	assert.deepEqual(result, verdict("unknown"));
	capture(t, calls, result);
});

for (const [name, reply] of unparseableAnswers) {
	test(`the Messages judge handles a 2xx answer with ${name}`, async (t) => {
		const { judge, calls } = messagesFixture(reply);
		const result = await judge.grade(judgeInput);
		capture(t, calls, result);
		assert.equal(calls.length, 1, "a completed grader answer gets exactly one Messages POST");
		assert.deepEqual(result, malformedVerdict);
	});
}

test("the Messages judge returns unknown when the endpoint cannot supply a verdict", async (t) => {
	const malformed = () => messagesReply("No grade.");
	const { judge, calls } = messagesFixture(malformed, undefined, malformed);
	const result = await judge.grade(judgeInput);
	assert.deepEqual(result, malformedVerdict);
	assert.equal(calls.length, 1);
	capture(t, calls, result);
});

for (const [name, reply, signal, error] of [
	["non-2xx", () => Response.json({ error: { message: "overloaded" } }, { status: 529 }), undefined, /the grader's endpoint answered 529: overloaded/],
	["transport rejection", () => { throw new Error("connection lost"); }, undefined, /connection lost/],
	["cancellation", () => assert.fail("an aborted request cannot answer"), AbortSignal.abort(new Error("judge stopped")), /judge stopped/],
]) {
	test(`the Messages judge preserves ${name} without resending`, async (t) => {
		const { judge, calls } = messagesFixture(reply);
		let observed;
		await assert.rejects(judge.grade(judgeInput, signal), (caught) => {
			observed = caught.message;
			return error.test(observed);
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0].signal, signal);
		capture(t, calls, { error: observed });
	});
}

test("cancellation during a 2xx body read keeps its error without resending", { timeout: 5_000 }, async (t) => {
	const controller = new AbortController();
	const reason = new Error("judge stopped during body");
	const reading = Promise.withResolvers();
	const { judge, calls } = messagesFixture(() => new Response(new ReadableStream({
		start(stream) {
			controller.signal.addEventListener("abort", () => stream.error(reason), { once: true });
		},
		pull() {
			reading.resolve();
		},
	}, { highWaterMark: 0 })));
	const rejected = assert.rejects(judge.grade(judgeInput, controller.signal), (error) => error === reason);
	await reading.promise;
	controller.abort(reason);
	await rejected;
	capture(t, calls, { error: reason.message });
	assert.equal(calls.length, 1, "a cancelled body cannot cause another POST");
});

test("a completed malformed answer is recorded once for a judged passing check", async (t) => {
	const s = store();
	const worlds = [];
	const { judge, calls } = messagesFixture(() => messagesReply("I think it passed."));
	const [result] = await runBench({
		tasks: fakeTasks("fake.settings.volume-judged"),
		arms: [arm("fake-right")],
		seeds: [1],
		backend: fakeBackend({ agents: FAKE_AGENTS, worlds }),
		store: s,
		judge,
	});
	const grades = recordOf(s, result.run).filter((entry) => entry.kind === ENTRY.grade).map((entry) => entry.data);
	const queuePath = join(s.dir, "human-queue.jsonl");
	const queue = existsSync(queuePath) ? jsonl(queuePath).map(({ run, record, ...item }) => item) : [];
	const projected = { stage1: result.stage1, outcome: result.outcome, by: result.by, grade: result.grade, queue: result.queue };
	capture(t, calls, { projected, grades, queue, episodes: worlds.length });
	assert.equal(worlds.length, 1, "the grader's verdict does not retry the bench episode");
	assert.equal(result.stage1, "pass");
	assert.equal(result.by, "grader");
	assert.equal(result.outcome, "fail", "malformed is an unknown verdict in the report");
	assert.deepEqual(grades, [{ judge: judge.id, ...malformedVerdict }]);
	assert.equal(result.grade.verdict, "unknown");
	assert.equal(result.queue, "the grader can't tell");
	assert.equal(queue.length, 1);
	assert.equal(queue[0].reason, result.queue);
	assert.deepEqual(queue[0].grade, malformedVerdict);
	assert.equal(calls.length, 1);
});
