import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEDIA_MAX_CALLS } from "../dist/runner/media-failure.js";
import { mediaDeclarations, runMediaProgram } from "../dist/runner/media-program.js";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";

const signal = new AbortController().signal;
const mode = process.env[SCRIPT_JAIL_ENV];
const binary = process.env[SCRIPT_JAIL_PATH_ENV];
const dir = mkdtempSync(join(tmpdir(), "media-program-"));
// In the package suite, stand in for the Linux launcher only. The real script host, VM and parent
// protocol still run. Set AGENTRUN_SCRIPT_JAIL_PATH to exercise confinement with the built launcher.
const launcher = join(dir, "launch");
writeFileSync(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
process.env[SCRIPT_JAIL_PATH_ENV] = binary || launcher;
process.env[SCRIPT_JAIL_ENV] = "required";
after(() => {
  keepWarmChild(false);
  for (const [name, value] of [[SCRIPT_JAIL_ENV, mode], [SCRIPT_JAIL_PATH_ENV, binary]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const up = { id: "demo/up", name: "Enlarge", category: "image-to-image" };
const page = { models: [up], loading: false };
const photo = { ref: "photo", mime: "image/png", bytes: 100 };
const still = { ...photo, ref: "still" };
const clip = { ref: "clip", mime: "video/mp4", bytes: 200 };
const file = { run_id: "demo", path: "media/movie.mp4", mime: clip.mime, bytes: clip.bytes };
const result = (asset) => ({ files: [asset], data: null });
const record = ({ index, kind, digest }, result) => ({ index, kind, digest, result });
async function pending(program, records = []) {
  const step = await runMediaProgram(program, records, signal);
  assert.equal(step.status, "pending");
  assert.match(step.call.digest, /^[a-f0-9]{64}$/);
  return step.call;
}
// A refusal of the caller's own program or input: a MediaProblem of `kind`, its words the host's.
const problem = (kind) => (error) => {
  assert.equal(error.reason?.kind, kind, error.message);
  return true;
};

test("the generated declarations name all five calls and the returned assets", () => {
  const text = mediaDeclarations();
  for (const name of ["list", "search", "upload", "run", "save"]) assert.ok(text.includes(name + "("), text);
  for (const field of ["next_cursor", "input_schema", "attachment_id", "files", "mime", "bytes", "run_id"]) assert.ok(text.includes(field));
});

test("search returns a page for text and the requested model for an exact ID", async () => {
  assert.equal(mediaDeclarations().match(/search\(args:/g)?.length, 2);
  const program = { code: 'return await media.search({q:"detail"})' };
  const query = await pending(program);
  assert.deepEqual(await runMediaProgram(program, [record(query, page)], signal), { status: "complete", value: page });
  await assert.rejects(runMediaProgram(program, [record(query, up)], signal), /Invalid media result/);
  const exact = { code: 'return await media.search({id:"demo/up"})' };
  const lookup = await pending(exact);
  await assert.rejects(runMediaProgram(exact, [record(lookup, { ...up, id: "other" })], signal), /Invalid media result/);
});

const chain = {
  javascript: `
    const page = await media.list({})
    const model = await media.search({id: page.models[0].id})
    const photo = await media.upload({attachment_id: "sample"})
    const first = await media.run({model: model.id, input: {image_url: photo}})
    const last = await media.run({model: "demo/animate", input: {image_url: first.files[0]}})
    return await media.save({file: last.files[0], path: "media/movie.mp4"})
  `,
  python: `page = await media.list()
model = await media.search(id=page["models"][0]["id"])
photo = await media.upload({"attachment_id": "sample"})
first = await media.run(model=model["id"], input={"image_url": photo})
last = await media.run(model="demo/animate", input={"image_url": first["files"][0]})
return await media.save(file=last["files"][0], path="media/movie.mp4")`,
};

for (const [language, code] of Object.entries(chain)) {
  test(`${language} resumes after each awaited call using only the successful prefix`, async () => {
    const program = { language, code };
    const records = [];
    for (const [kind, args, answer] of [
      ["list", {}, page],
      ["search", { id: up.id }, up],
      ["upload", { attachment_id: "sample" }, photo],
      ["run", { model: up.id, input: { image_url: photo } }, result(still)],
      ["run", { model: "demo/animate", input: { image_url: still } }, result(clip)],
      ["save", { file: clip, path: file.path }, file],
    ]) {
      const call = await pending(program, JSON.parse(JSON.stringify(records)));
      assert.equal(call.index, records.length + 1);
      assert.equal(call.kind, kind);
      assert.deepEqual(call.args, args);
      records.push(record(call, answer));
    }
    assert.deepEqual(await runMediaProgram(program, records, signal), { status: "complete", value: file });
  });

  test(`${language} takes each form an upload's refusal names, and refuses an asset by that sentence`, async () => {
    const upload = (args) => pending({ language, code: `return await media.upload(${JSON.stringify(args)})` });
    for (const args of [{ file_id: "a" }, { attachment_id: "a" }, { context_path: "a/b.png" }, { run_id: "a", path: "b.png" }, "https://example.org/a.png"]) {
      assert.deepEqual((await upload(args)).args, args);
    }
    await assert.rejects(upload(photo), (error) => {
      assert.deepEqual(error.reason, { kind: "input_file", why: "upload_form" });
      assert.match(error.message, /\{ file_id \}, \{ attachment_id \}, \{ context_path \} or \{ run_id, path \}, or as a public https:\/\/ address/);
      assert.doesNotMatch(error.message, /asset/);
      return true;
    });
  });

  test(`${language} accepts an HTTPS source string and a script with zero effects`, async () => {
    const url = "https://example.org/image.png";
    assert.equal((await pending({ language, code: `return await media.upload("${url}")` })).args, url);
    assert.deepEqual(await runMediaProgram({ language, code: "return 42" }, [], signal), { status: "complete", value: 42 });
  });

  test(`${language} preserves image-shaped JSON, including nested values in a recorded result`, async () => {
    const program = { language, code: 'return await media.run({"model":"demo/up","input":{}})' };
    const first = await pending(program);
    const value = { files: [], data: [{ type: "image", data: "label" }, { type: "image" }] };
    assert.deepEqual(await runMediaProgram(program, [record(first, value)], signal), { status: "complete", value });
  });

  test(`${language} rejects concurrent paid calls before dispatching the second`, async () => {
    const run = 'media.run({"model":"demo/up","input":{}})';
    const other = run.replace("demo/up", "demo/second");
    const program = { language, code: language === "javascript" ? `await Promise.all([${run}, ${other}])` : `a = ${run}\nb = ${other}\nreturn await b` };
    // The VM can report the concurrent call before the host parks the first one.
    // Either order must leave the second call undispatched, even on replay.
    const first = await pending({ language, code: `return await ${run}` });
    await runMediaProgram(program, [], signal).then(
      step => assert.deepEqual(step, { status: "pending", call: first }),
      problem("sequential"),
    );
    // The caller's program made the overlap: it reads as theirs, in the host's words, never as the runner failing.
    await assert.rejects(runMediaProgram(program, [record(first, result(still))], signal), problem("sequential"));
  });
}

test("matching uses position, operation and canonical argument digest, including nested fields", async () => {
  const program = { code: 'return await media.run({model:"demo",input:{layers:[1,2],size:{w:2,h:1}}})' };
  const first = await pending(program);
  const replay = record(first, result(still));
  const reordered = { code: 'return await media.run({input:{size:{h:1,w:2},layers:[1,2]},model:"demo"})' };
  assert.deepEqual(await runMediaProgram(reordered, [replay], signal), { status: "complete", value: result(still) });
  for (const changed of [{ index: 2 }, { kind: "save" }, { digest: "changed" }]) {
    await assert.rejects(runMediaProgram(program, [{ ...replay, ...changed }], signal), /replay mismatch/);
  }
  await assert.rejects(runMediaProgram({ code: program.code.replace("[1,2]", "[2,1]") }, [replay], signal), /replay mismatch/);
  await assert.rejects(runMediaProgram({ code: "return null" }, [replay], signal), /replay mismatch/);
  await assert.rejects(runMediaProgram(program, [record(first, { ...result(still), extra: "private" })], signal), /Invalid media result/);
});

test("replayed code sees the same clock and random numbers, with no host capabilities", async () => {
  const program = { code: `
    if ([typeof process, typeof require, typeof fetch, typeof tools].some(t => t !== "undefined")) throw Error()
    return await media.run({model:"demo",input:{seed: Math.random(), clock: Date.now()}})
  ` };
  const call = await pending(program);
  const record1 = record(call, result(still));
  assert.deepEqual(await runMediaProgram(program, [record1], signal), { status: "complete", value: record1.result });
});

test("a script exception or a malformed second call after a completed step yields no later intent", async () => {
  const code = 'await media.run({model:"demo", input:{}});';
  const records = [record(await pending({ code }), result(still))];
  const after = 'await media.run({model:"second",input:{}})';
  await assert.rejects(runMediaProgram({ code: code + 'throw Error("private");' + after }, records, signal),
    (error) => error.reason?.kind === "program" && !error.message.includes("private"));
  await assert.rejects(runMediaProgram({ code: code + 'try {await media.list({x:1})} catch {};' + after }, records, signal), problem("arguments"));
  assert.deepEqual(records[0].result, result(still));
});

test("invalid controls, sources, file paths and payloads never produce an intent", async () => {
  for (const [kind, args] of [
    ["search", { id: up.id, q: "up" }],
    ["search", { q: "" }],
    ["upload", { file_id: "f", attachment_id: "a" }],
    ["upload", { context_path: "/absolute" }],
    ["upload", { disk_path: "a/../b" }],
    ["upload", "https://user@example.org"],
    ["upload", "http://example.org"],
    ["save", { file: clip, path: "../escape" }],
    ["run", { model: "demo", input: [], price: 1 }],
    ["run", { model: "demo", input: {}, price: 1 }],
    ["run", { model: "demo", input: { files: ["data:audio/mpeg;base64,QQ=="] } }],
  ]) {
    const program = { code: `return await media.${kind}(${JSON.stringify(args)})` };
    const inline = JSON.stringify(args).includes("data:");
    // An upload's one argument is its file: a wrong one is named as a file.
    await assert.rejects(runMediaProgram(program, [], signal), problem(inline ? "inline_data" : kind === "upload" ? "input_file" : "arguments"));
  }
});

test("the bounds apply to a replayed prefix, new calls and returned JSON", async () => {
  await assert.rejects(runMediaProgram({ code: 'return "a".repeat(300000)' }, [], signal), /byte limit/);
  await assert.rejects(runMediaProgram({ code: 'return await media.run({model:"demo",input:{foo:"a".repeat(300000)}})' }, [], signal), problem("arguments"));
  await assert.rejects(runMediaProgram({ code: 'let a = []; for(let i=0; i<40; i++) a = [a]; return a;' }, [], signal), /nesting limit/);
});

const listing = {
  javascript: (calls) => `for (let i = 0; i < ${calls}; i++) { try { await media.list({}) } catch {} }\nreturn "done"`,
  python: (calls) => `for i in range(${calls}):\n    try:\n        await media.list()\n    except Exception:\n        pass\nreturn "done"`,
};
for (const [language, code] of Object.entries(listing)) {
  test(`${language}: a program at the call limit completes, and one more call ends it by the limit's name`, async () => {
    const one = record(await pending({ language, code: code(1) }), page);
    const answered = (count) => Array.from({ length: count }, (_, i) => ({ ...one, index: i + 1 }));
    assert.equal((await pending({ language, code: code(MEDIA_MAX_CALLS) }, answered(MEDIA_MAX_CALLS - 1))).index, MEDIA_MAX_CALLS);
    assert.deepEqual(await runMediaProgram({ language, code: code(MEDIA_MAX_CALLS) }, answered(MEDIA_MAX_CALLS), signal), { status: "complete", value: "done" });
    // The program's own try/catch does not continue past it.
    const over = { language, code: code(MEDIA_MAX_CALLS + 1) };
    for (const count of [MEDIA_MAX_CALLS, MEDIA_MAX_CALLS + 1]) {
      await assert.rejects(runMediaProgram(over, answered(count), signal), (error) => {
        assert.deepEqual(error.reason, { kind: "call_limit", limit: MEDIA_MAX_CALLS, finished: count });
        return true;
      });
    }
  });
}

test("a sandbox that fails to start is started once more, and the program goes on", async () => {
  const previous = process.env[SCRIPT_JAIL_PATH_ENV];
  const flaky = join(dir, "flaky-launcher"), starts = join(dir, "starts");
  writeFileSync(flaky, `#!/bin/sh\necho x >> ${starts}\n[ "$(wc -l < ${starts})" -le "$FAILS" ] && exit 1\nexec ${previous} "$@"\n`.replace("$FAILS", "1"), { mode: 0o700 });
  process.env[SCRIPT_JAIL_PATH_ENV] = flaky;
  keepWarmChild(false);
  try {
    for (const language of ["javascript", "python"]) {
      rmSync(starts, { force: true });
      assert.deepEqual(await runMediaProgram({ code: "return 1", language }, [], signal), { status: "complete", value: 1 });
      assert.equal(readFileSync(starts, "utf8").trim().split("\n").length, 2);
    }
  } finally {
    process.env[SCRIPT_JAIL_PATH_ENV] = previous;
    keepWarmChild(true);
  }
});

test("a script host that disappears after admission has a specific error without the launcher path", async () => {
  const previous = process.env[SCRIPT_JAIL_PATH_ENV];
  process.env[SCRIPT_JAIL_PATH_ENV] = join(dir, "absent-launcher");
  try {
    for (const language of ["javascript", "python"]) {
      await assert.rejects(runMediaProgram({ code: "return 1", language }, [], signal), error => {
        assert.equal(error.reason.kind, "jail");
        assert.doesNotMatch(error.message, /absent-launcher/);
        return true;
      });
    }
  } finally {
    process.env[SCRIPT_JAIL_PATH_ENV] = previous;
  }
});

for (const language of ["javascript", "python"]) {
  test(`${language}: the caller's syntax error or exception is theirs, without its words`, async () => {
    const broken = language === "python" ? "x = (\nreturn 1" : "return (private";
    const thrown = language === "python" ? 'raise ValueError("private")' : 'throw new Error("private")';
    for (const code of [broken, thrown]) {
      await assert.rejects(runMediaProgram({ language, code }, [], signal), (error) => {
        assert.equal(error.reason?.kind, "program", error.message);
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
    }
  });
}

// A fault of the runner, its jail or its time is never the caller's program: it keeps the runner's own failure.
test("a script that runs out of time, or a jail that is off or misset, never reads as the caller's program", async () => {
  await assert.rejects(runMediaProgram({ code: "while (true) {}" }, [], signal, 100), (error) => {
    assert.equal(error.reason, undefined);
    assert.match(error.message, /Media program failed/);
    return true;
  });
  for (const setting of ["off", "misset-value"]) {
    process.env[SCRIPT_JAIL_ENV] = setting;
    try {
      for (const code of ["return 1", "return (private"]) {
        await assert.rejects(runMediaProgram({ code }, [], signal), (error) => {
          assert.equal(error.reason?.kind, "jail", `${setting}: ${error.message}`);
          return true;
        });
      }
    } finally {
      process.env[SCRIPT_JAIL_ENV] = "required";
    }
  }
});

test("cancellation, invalid language, exhausted time and unavailable jail fail closed", async () => {
  const program = { code: "return await media.list()" };
  await assert.rejects(runMediaProgram(program, [], AbortSignal.abort(Error("cancelled"))), /cancelled/);
  await assert.rejects(runMediaProgram({ ...program, language: "other" }, [], signal), /language/);
  await assert.rejects(runMediaProgram({ code: "#".repeat(65537) }, [], signal), /64 KiB/);
  await assert.rejects(runMediaProgram(program, [], signal, 0), /time exhausted/);
  await assert.rejects(runMediaProgram({ code: "while (true) {}" }, [], signal, 100), /failed/);
  process.env[SCRIPT_JAIL_ENV] = "off";
  try {
    await assert.rejects(runMediaProgram(program, [], signal), /require the script jail/);
  } finally {
    process.env[SCRIPT_JAIL_ENV] = "required";
  }
});
