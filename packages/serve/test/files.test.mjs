// A run's files: work/ only, its dotfiles (the run's skills among them) never listed or served, paths checked first.
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { follow, runDir, serve, startRun } from "./support.mjs";

test("the files a run wrote are listed and served raw; dot segments, .. and symlinks are refused with the contract's codes", async (t) => {
  const { api, data, baseUrl, token, port } = await serve(t);
  const { run_id } = await startRun(api, "writer", "Write the report.", { tools: ["write"], skills: ["cite"] }, { "cite/SKILL.md": "# Cite\n" });
  await follow(api, run_id, ["completed"]).catch(async (error) => {
    throw new Error(`${error.message}: ${JSON.stringify((await api("GET", `/runs/${run_id}`)).body)}`);
  });
  const work = join(runDir(data, run_id), "work");
  await writeFile(join(work, "page.html"), "<script>alert(1)</script>");
  await mkdir(join(work, "sub"));
  await writeFile(join(work, "sub", "a b.txt"), "spaced");
  await writeFile(join(work, "résumé final.txt"), "named");
  await writeFile(join(data, "outside.txt"), "secret");
  await symlink(join(data, "outside.txt"), join(work, "link.txt"));
  const list = await api("GET", `/runs/${run_id}/files`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.files.map((f) => f.path), ["inputs/message.md", "page.html", "report.md", "résumé final.txt", "sub/a b.txt"], "the run's message, and no dotfile, no .agents/skills, no symlink");
  assert.deepEqual([list.body.complete, list.body.truncated], [true, false]);
  const report = await fetch(`${baseUrl}/runs/${run_id}/files/report.md`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(await report.text(), "# Report\n\nThe answer is 42.\n");
  assert.equal(report.headers.get("x-content-type-options"), "nosniff");
  const page = await fetch(`${baseUrl}/runs/${run_id}/files/page.html`, { headers: { authorization: `Bearer ${token}` } });
  // The V1 rule: agent-written HTML is served inline, only under a sandbox CSP (an opaque origin, no scripts, no
  // network).
  const csp = page.headers.get("content-security-policy");
  assert.equal(csp, "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; form-action 'none'");
  assert.doesNotMatch(csp, /allow-scripts/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(page.headers.get("content-disposition"), null, "inline, not a download");
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  const spaced = await fetch(`${baseUrl}/runs/${run_id}/files/sub/a%20b.txt?download=1`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual([await spaced.text(), spaced.headers.get("content-disposition")], ["spaced", "attachment; filename=\"a b.txt\"; filename*=UTF-8''a%20b.txt"]);
  // A name past ASCII: an ASCII stand-in for old clients, and the name itself as filename* (RFC 6266).
  const named = await fetch(`${baseUrl}/runs/${run_id}/files/r%C3%A9sum%C3%A9%20final.txt?download=1`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual([await named.text(), named.headers.get("content-disposition")], ["named", "attachment; filename=\"r_sum_ final.txt\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20final.txt"]);
  const { request } = await import("node:http");
  // Sent as written: fetch would fold `..` and `%2E%2E` segments before they reach the server.
  const code = (path) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: `/v2/runs/${run_id}/files/${path}`, headers: { authorization: `Bearer ${token}` } }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk)).on("end", () => resolve(JSON.parse(text).error.code));
      });
      req.once("error", reject).end();
    });
  // A link to a directory of the server's is neither served through nor listed.
  await symlink(data, join(work, "d"));
  assert.equal(await code("d/outside.txt"), "not_found");
  assert.ok(!(await api("GET", `/runs/${run_id}/files`)).body.files.some((f) => f.path === "d" || f.path.startsWith("d/")), "a linked directory is not listed");
  assert.equal(await code(".agents/skills/cite/SKILL.md"), "system_file_forbidden");
  assert.equal(await code("sub/%2E%2E/report.md"), "invalid_file_path");
  assert.equal(await code("sub/../../../agent.sqlite"), "invalid_file_path");
  assert.equal(await code("sub//a"), "invalid_file_path");
  assert.equal(await code("sub%5Ca"), "invalid_file_path");
  assert.equal(await code("link.txt"), "not_found");
  assert.equal(await code("missing.txt"), "not_found");
});

test("a run file whose extension names an object's own property (.constructor, .__proto__) is listed with no type and served as octet-stream", async (t) => {
  const { api, data, baseUrl, token } = await serve(t);
  const { run_id } = await startRun(api, "plain", "Hello.");
  await follow(api, run_id, ["completed"]);
  const work = join(runDir(data, run_id), "work");
  for (const name of ["x.constructor", "x.__proto__"]) await writeFile(join(work, name), `bytes of ${name}`);
  const list = await api("GET", `/runs/${run_id}/files`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  for (const name of ["x.constructor", "x.__proto__"]) {
    const entry = list.body.files.find((f) => f.path === name);
    assert.ok(entry && "content_type" in entry && entry.content_type === null, `${name}: ${JSON.stringify(entry)}`);
    const res = await fetch(`${baseUrl}/runs/${run_id}/files/${name}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200, `${name}: ${res.status}`);
    assert.equal(res.headers.get("content-type"), "application/octet-stream", name);
    assert.equal(res.headers.get("content-disposition"), `attachment; filename="${name}"; filename*=UTF-8''${name}`, "a download, as any type not shown inline");
    assert.equal(await res.text(), `bytes of ${name}`);
  }
});

test("a download's name keeps no control or format character, a bidi override among them, and no lone surrogate", async () => {
  const { attachment } = await import("../dist/file-types.js");
  // "invoice<RLO>fdp.exe" would show as "invoiceexe.pdf" in a download dialog that decodes filename*.
  assert.equal(attachment("invoice‮fdp.exe"), "attachment; filename=\"invoice_fdp.exe\"; filename*=UTF-8''invoice_fdp.exe");
  for (const mark of ["\u0007", "‎", "‏", "‪", "‫", "‬", "‭", "⁦", "⁧", "⁨", "⁩", "\ud800", "\udc00"]) {
    assert.equal(attachment(`a${mark}b.txt`), "attachment; filename=\"a_b.txt\"; filename*=UTF-8''a_b.txt", `U+${mark.charCodeAt(0).toString(16)}`);
  }
  assert.equal(attachment("résumé.txt"), "attachment; filename=\"r_sum_.txt\"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt", "a letter past ASCII is kept");
});
