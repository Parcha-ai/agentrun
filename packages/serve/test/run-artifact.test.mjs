// A run's main artifact: the one deliverable a console shows first, named by what travels with the agent (its
// output schema's x-artifact, its workflow's artifact or report node, else its answer), never guessed from a file's name.
// The run's read serves it as result.artifact (openapi artifact/1); the run's own read also looks for its file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, serve } from "./support.mjs";

const { artifactKindOf, artifactProblem, embedsOf, runArtifactOf, runFilePath, withArtifactFile, X_ARTIFACT } = await import("../dist/run-artifact.js");

/** A launch video's answer schema, cut down: the cut's path (named in x-artifact) and a report that embeds it. */
const VIDEO = {
  type: "object",
  required: ["video_path", "report_markdown"],
  properties: {
    video_path: { type: ["string", "null"], title: "Launch video" },
    report_markdown: { type: "string", contentMediaType: "text/markdown" },
    files: { type: "array", items: { type: "string" } },
  },
  [X_ARTIFACT]: "video_path",
};
const NONE = { main: null, embeds: [], problem: null };
/** A schema whose finished file is under an object property, film.path, beside its parts in an array. */
const FILM = {
  type: "object",
  properties: {
    film: { type: "object", properties: { path: { type: ["string", "null"], title: "The film" }, seconds: { type: "number" } } },
    files: { type: "array", items: { type: "object", properties: { saved_path: { type: "string" } } } },
    report_markdown: { type: "string", contentMediaType: "text/markdown" },
  },
};

test("x-artifact names one string property, at the root or under object properties (film.path): anything else is refused, said in words", () => {
  assert.equal(artifactProblem(VIDEO), undefined);
  assert.equal(artifactProblem({ ...VIDEO, [X_ARTIFACT]: undefined }), undefined, "absent is fine");
  assert.equal(artifactProblem({ ...VIDEO, [X_ARTIFACT]: "report_markdown" }), undefined, "a Markdown field: the report itself");
  assert.match(artifactProblem({ ...VIDEO, [X_ARTIFACT]: "" }), /is the name of one of the output's properties/);
  assert.match(artifactProblem({ ...VIDEO, [X_ARTIFACT]: ["video_path"] }), /is the name of one of the output's properties/);
  assert.match(artifactProblem({ ...VIDEO, [X_ARTIFACT]: "clip" }), /names "clip", which the schema's properties have no field for/);
  assert.equal(artifactProblem({ ...FILM, [X_ARTIFACT]: "film.path" }), undefined, "a string under an object property, by its dotted name");
  assert.match(artifactProblem({ ...FILM, [X_ARTIFACT]: "film.seconds" }), /names "film.seconds", which is not a string/);
  assert.match(artifactProblem({ ...FILM, [X_ARTIFACT]: "film.nope" }), /no field for/);
  assert.match(artifactProblem({ ...FILM, [X_ARTIFACT]: "files.saved_path" }), /no field for/, "never inside an array");
  assert.match(artifactProblem({ ...VIDEO, [X_ARTIFACT]: "files" }), /names "files", which is not a string/);
  assert.match(artifactProblem({ type: "object", [X_ARTIFACT]: "video_path" }), /no field for/, "a schema with no properties names none");
});

test("a file's kind is read from its extension; a deck is slides; an unknown one is a file", () => {
  const kinds = Object.fromEntries(["a.md", "site/index.html", "v.mp4", "v.webm", "a.mp3", "a.wav", "i.png", "i.jpg", "d.pdf", "deck.pptx", "data.csv", "x.zip", "noext"].map((p) => [p, artifactKindOf(p)]));
  assert.deepEqual(kinds, { "a.md": "report", "site/index.html": "html", "v.mp4": "video", "v.webm": "video", "a.mp3": "audio", "a.wav": "audio", "i.png": "image", "i.jpg": "image", "d.pdf": "pdf", "deck.pptx": "slides", "data.csv": "file", "x.zip": "file", noext: "file" });
});

test("a run file's path is relative and stays in the run's folder: ./ dropped, taken literally, anything else none", () => {
  assert.equal(runFilePath("./media/launch.mp4"), "media/launch.mp4");
  assert.equal(runFilePath("media/100%.png"), "media/100%.png", "a declared path is a file's name, never decoded");
  assert.equal(runFilePath("report%202026.md"), "report%202026.md");
  for (const raw of ["/etc/passwd", "../x.mp4", "media/../../x", "https://example.com/v.mp4", "data:video/mp4;base64,AA", "C:\\x.mp4", "#top", "a//b", ""]) assert.equal(runFilePath(raw), undefined, raw);
});

test("a report's embeds are the run files it shows as images, in order, each once: links, URLs, escapes and inputs are not", () => {
  const md = [
    "![The cut](media/launch.mp4)",
    "[the plan](media/plan.json)",
    "![remote](https://cdn.example/x.png)",
    "![again](./media/launch.mp4)",
    '![titled](media/poster.png "Poster")',
    "![angled](<media/my%20clip.mp4>)",
    "![escape](../secrets.txt)",
    "![handed](inputs/brief.pdf)",
    "![chart](charts/q4(1).png)",
    "![escaped](media/a\\)b.png)",
    "```md\n![sample](example.png)\n```",
    "Write `![inline](inline.png)` to embed one.",
    "~~~~\n![tilde](tilde.png)\n~~~~",
    "![bad escape](%E0%A4%A)",
  ].join("\n\n");
  assert.deepEqual(embedsOf(md), ["media/launch.mp4", "media/poster.png", "media/my clip.mp4", "charts/q4(1).png", "media/a)b.png"]);
});

test("an agent with no output schema: its answer is the report, with the files it embeds", () => {
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: undefined, output: null, finalAnswer: "Done.\n\n![chart](out/chart.png)" }), { main: { kind: "report", field: "final_answer" }, embeds: ["out/chart.png"], problem: null });
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: undefined, output: null, finalAnswer: null }), NONE, "no answer: none");
});

test("x-artifact naming a path: that run file, titled by its field, with the report's embeds beside it", () => {
  const output = { video_path: "./media/launch.mp4", report_markdown: "![cut](media/launch.mp4)\n\n![poster](media/poster.png)", files: ["media/clip-1.mp4"] };
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: VIDEO, output, finalAnswer: "…" }), {
    main: { kind: "video", path: "media/launch.mp4", content_type: "video/mp4", field: "video_path", title: "Launch video" },
    embeds: ["media/launch.mp4", "media/poster.png"],
    problem: null,
  });
});

test("x-artifact naming a path under an object property (film.path): that run file, titled by its field; empty, said so", () => {
  const schema = { ...FILM, [X_ARTIFACT]: "film.path" };
  const output = { film: { path: "media/film.mp4", seconds: 30 }, files: [{ saved_path: "media/clip-1.mp4" }], report_markdown: "# Film\n\n![The film](media/film.mp4)" };
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema, output, finalAnswer: "…" }), { main: { kind: "video", path: "media/film.mp4", content_type: "video/mp4", field: "film.path", title: "The film" }, embeds: ["media/film.mp4"], problem: null });
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema, output: { ...output, film: { path: null, seconds: null } }, finalAnswer: "…" }).problem, { code: "unset", field: "film.path", path: null });
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema, output: { ...output, film: null }, finalAnswer: "…" }).problem, { code: "unset", field: "film.path", path: null }, "a missing parent is an empty field");
});

test("a path x-artifact names that isn't shown says why, never another file in its place", () => {
  const of = (video_path) => runArtifactOf({ kind: "agentic", schema: VIDEO, output: { video_path, report_markdown: "r" }, finalAnswer: "…" });
  assert.deepEqual(of(null), { main: null, embeds: [], problem: { code: "unset", field: "video_path", path: null } });
  assert.deepEqual(of("../launch.mp4"), { main: null, embeds: [], problem: { code: "outside_workspace", field: "video_path", path: "../launch.mp4" } });
  assert.deepEqual(of("inputs/brief.mp4"), { main: null, embeds: [], problem: { code: "input_file", field: "video_path", path: "inputs/brief.mp4" } });
});

test("a schema with no x-artifact: its first Markdown field is the report; none, and nothing is named", () => {
  const { [X_ARTIFACT]: _named, ...plain } = VIDEO;
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: plain, output: { video_path: "media/launch.mp4", report_markdown: "# Launch\n\n![cut](media/launch.mp4)" }, finalAnswer: "…" }), { main: { kind: "report", field: "report_markdown" }, embeds: ["media/launch.mp4"], problem: null });
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: { type: "object", properties: { n: { type: "number" } } }, output: { n: 1 }, finalAnswer: "…" }), NONE, "fields only: the console shows its fields");
  // x-artifact naming the Markdown field: the report, titled by its field.
  const titled = { ...VIDEO, [X_ARTIFACT]: "report_markdown", properties: { ...VIDEO.properties, report_markdown: { type: "string", contentMediaType: "text/markdown", title: "Brief" } } };
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: titled, output: { report_markdown: "# Brief" }, finalAnswer: "…" }).main, { kind: "report", field: "report_markdown", title: "Brief" });
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: titled, output: { report_markdown: "  " }, finalAnswer: "…" }), { main: null, embeds: [], problem: { code: "unset", field: "report_markdown", path: null } }, "its report empty: said");
  // A stored x-artifact the save would refuse names nothing: the first Markdown field is the report.
  assert.deepEqual(runArtifactOf({ kind: "agentic", schema: { ...VIDEO, [X_ARTIFACT]: "files" }, output: { report_markdown: "r" }, finalAnswer: "…" }).main, { kind: "report", field: "report_markdown" });
});

test("a workflow: its artifact node's file, else its report node's text, else none", () => {
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { artifact: { path: "site/index.html", filename: "index.html", type: "html" } }, finalAnswer: null }), { main: { kind: "html", path: "site/index.html", content_type: "text/html; charset=utf-8", field: "artifact", title: "index.html" }, embeds: [], problem: null });
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { report_markdown: "# R\n\n![x](a.png)" }, finalAnswer: null }), { main: { kind: "report", field: "report_markdown" }, embeds: ["a.png"], problem: null });
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { artifact: { path: "r.md", type: "markdown" }, report_markdown: "# R" }, finalAnswer: null }).main, { kind: "report", field: "report_markdown" }, "a prose artifact is its report");
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { path: "out/site.html", filename: "site.html", type: "website", app_type: "static_site" }, finalAnswer: null, selects: "artifact" }), { main: { kind: "html", path: "out/site.html", content_type: "text/html; charset=utf-8", field: "output", title: "site.html" }, embeds: [], problem: null }, "an output that selects the artifact (output.path: \"artifact\") is it");
  const state = { path: "src/index.ts", type: "typescript", report_markdown: "# Review" };
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: state, finalAnswer: null }).main, { kind: "report", field: "report_markdown" }, "fields that look like an artifact's are the workflow's data, not its artifact");
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { artifact: { path: "a.html" }, verdict: "ok" }, finalAnswer: null, selects: "verdict" }), NONE, "an output that selects other state names no artifact");
  assert.deepEqual(runArtifactOf({ kind: "workflow", schema: undefined, output: { verdict: "ok" }, finalAnswer: null }), NONE);
});

/** A workspace's refusal, as workspace.ts's WorkspaceError carries it: its code. */
const refused = (code) => Object.assign(new Error(`workspace: ${code}`), { code });

test("the run's own read looks for the file: its size when it is a file there, missing when it looked and found none, the declaration kept when it could not look", async () => {
  const named = runArtifactOf({ kind: "agentic", schema: VIDEO, output: { video_path: "media/launch.mp4", report_markdown: "r" }, finalAnswer: "…" });
  assert.equal((await withArtifactFile(named, async () => ({ kind: "file", size: 42 }))).main.size_bytes, 42);
  for (const stat of [async () => undefined, async () => ({ kind: "dir", size: 0 }), async () => { throw refused("ESCAPE"); }, async () => { throw refused("NOT_FOUND"); }]) {
    assert.deepEqual(await withArtifactFile(named, stat), { main: null, embeds: [], problem: { code: "missing", field: "video_path", path: "media/launch.mp4" } });
  }
  for (const stat of [async () => { throw refused("UNAVAILABLE"); }, async () => { throw refused("TIMEOUT"); }, async () => { throw new Error("EACCES"); }]) {
    assert.deepEqual(await withArtifactFile(named, stat), named, "a look that failed proves nothing gone");
  }
  const report = runArtifactOf({ kind: "agentic", schema: undefined, output: null, finalAnswer: "hi" });
  assert.equal(await withArtifactFile(report, async () => { throw new Error("never asked"); }), report, "a report held as text opens no file");
});

test("the run's read serves result.artifact: a schema run's named file with its size, a free-form run's answer, a missing file said so; a save refuses a bad x-artifact", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("launch", { output_schema: VIDEO, tools: ["write"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await api("GET", "/agents/launch")).body.definition.output_schema[X_ARTIFACT], "video_path", "it reads back as saved");
  const run = async (id, content) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"]);
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  const answer = JSON.stringify({ video_path: "media/launch.mp4", report_markdown: "# Launch\n\n![cut](media/launch.mp4)" });
  const saved = await run("launch", `Save media/launch.mp4, then answer with this json: ${answer}`);
  assert.deepEqual(saved.result.artifact, { main: { kind: "video", path: "media/launch.mp4", content_type: "video/mp4", size_bytes: "made by the run\n".length, field: "video_path", title: "Launch video" }, embeds: ["media/launch.mp4"], problem: null });
  const missing = await run("launch", `Save media/other.mp4, then answer with this json: ${answer}`);
  assert.deepEqual(missing.result.artifact, { main: null, embeds: ["media/launch.mp4"], problem: { code: "missing", field: "video_path", path: "media/launch.mp4" } });
  assert.equal((await api("POST", "/agents", agent("plain", { tools: ["write"] }))).status, 201);
  const free = await run("plain", "Save out/chart.png, then embed it.");
  assert.deepEqual(free.result.artifact, { main: { kind: "report", field: "final_answer" }, embeds: ["out/chart.png"], problem: null });
  const refused = await api("POST", "/agents", agent("bad", { output_schema: { ...VIDEO, [X_ARTIFACT]: "files" } }));
  assert.deepEqual([refused.status, refused.body.error?.fields?.map((f) => [f.field, f.reason])], [422, [["definition.output_schema.x-artifact", "bad_format"]]]);
});

test("the result names its main artifact in an optional field (artifact/1)", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const result = doc.components.schemas.RunResult;
  const artifact = result.properties.artifact;
  assert.equal(artifact["x-agentrun-serve"], "artifact/1");
  assert.ok(!(result.required ?? []).includes("artifact"), "optional: a result without it reads as before");
  assert.deepEqual(artifact.required, ["main", "embeds", "problem"]);
  assert.deepEqual(artifact.properties.main.properties.kind.enum, ["report", "html", "video", "audio", "image", "pdf", "slides", "file"]);
  assert.deepEqual(artifact.properties.problem.properties.code.enum, ["unset", "outside_workspace", "input_file", "missing"]);
});
