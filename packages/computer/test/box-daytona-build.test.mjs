// box/build-daytona.py, run against a stand-in Daytona SDK and a stand-in ghcr.io: no network, no Daytona account. The
// box snapshot is made from the image the release published, so a deploy that registers agentrun-box-<hash> from that
// image can reuse it; with no published image it refuses, and --from-dockerfile builds from the Dockerfile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { recipeHash } from "../box/recipe.mjs";

const SCRIPT = fileURLToPath(new URL("../box/build-daytona.py", import.meta.url));
const HASH = recipeHash();
const AMD64 = `sha256:${"a".repeat(64)}`;
const dir = mkdtempSync(join(tmpdir(), "box-daytona-build-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// The SDK's names the script imports; create() writes what it was asked to make.
writeFileSync(join(dir, "daytona.py"), `import json, os
class _Fields:
    def __init__(self, **fields): self.__dict__.update(fields)
class CreateSnapshotParams(_Fields): pass
class Resources(_Fields): pass
class GpuType: H100 = "H100"
class Image:
    def __init__(self, steps): self.steps = steps
    @staticmethod
    def from_dockerfile(path): return Image(["FROM " + os.path.basename(path)])
    def dockerfile_commands(self, commands, context_dir=None): return Image(self.steps + commands)
class _Snapshots:
    def create(self, params, on_logs=None):
        image = params.image if isinstance(params.image, str) else {"dockerfile": params.image.steps}
        with open(os.environ["CREATED"], "w") as out:
            json.dump({"name": params.name, "image": image, "entrypoint": params.entrypoint, "resources": vars(params.resources)}, out)
class Daytona:
    def __init__(self): self.snapshot = _Snapshots()
`);
// ghcr.io as REGISTRY names it: a token, then the tag's manifest, or the status it fails with; every URL read is kept.
writeFileSync(join(dir, "sitecustomize.py"), `import io, json, os, urllib.error, urllib.request
class _Response(io.BytesIO):
    def __init__(self, body, headers):
        super().__init__(body)
        self.headers = headers
def urlopen(request, timeout=None):
    url = request if isinstance(request, str) else request.full_url
    with open(os.environ["READ"], "a") as out: out.write(url + "\\n")
    if "/token?" in url: return _Response(b'{"token": "t"}', {})
    registry = json.loads(os.environ["REGISTRY"])
    if registry["status"] != 200: raise urllib.error.HTTPError(url, registry["status"], "stand-in", {}, None)
    return _Response(json.dumps(registry["body"]).encode(), registry.get("headers", {}))
urllib.request.urlopen = urlopen
`);

let runs = 0;
/** Runs the script with args against registry; what it created (or null), what it read, its exit and its stderr. */
function build(args, registry) {
  const run = runs++;
  const created = join(dir, `created-${run}.json`);
  const read = join(dir, `read-${run}.txt`);
  const result = spawnSync("python3", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: "1", CREATED: created, READ: read, REGISTRY: JSON.stringify(registry) },
  });
  return {
    status: result.status,
    stderr: result.stderr,
    created: existsSync(created) ? JSON.parse(readFileSync(created, "utf8")) : null,
    read: existsSync(read) ? readFileSync(read, "utf8").trim().split("\n") : [],
  };
}

const INDEX = {
  status: 200,
  body: {
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      { digest: `sha256:${"b".repeat(64)}`, platform: { os: "unknown", architecture: "unknown" } },
      { digest: AMD64, platform: { os: "linux", architecture: "amd64" } },
    ],
  },
};

test("the box snapshot is made from the published image of its recipe, by its linux/amd64 digest", () => {
  const { status, created, read, stderr } = build([], INDEX);
  assert.equal(status, 0, stderr);
  assert.equal(read.at(-1), `https://ghcr.io/v2/parcha-ai/agentrun-box/manifests/${HASH}`);
  assert.deepEqual(created.name, `agentrun-box-${HASH}`);
  assert.equal(created.image, `ghcr.io/parcha-ai/agentrun-box@${AMD64}`);
  assert.deepEqual(created.resources, { cpu: 2, memory: 4, disk: 10 });
  assert.equal(created.entrypoint[0], "sh", "the Dockerfile's CMD stays its entrypoint");
});

test("a single-platform manifest is made from the digest the registry names", () => {
  const { status, created, stderr } = build([], { status: 200, body: { mediaType: "application/vnd.oci.image.manifest.v1+json" }, headers: { "Docker-Content-Digest": AMD64 } });
  assert.equal(status, 0, stderr);
  assert.equal(created.image, `ghcr.io/parcha-ai/agentrun-box@${AMD64}`);
});

test("with no published image of the recipe it refuses, and creates nothing", () => {
  const { status, created, stderr } = build([], { status: 404 });
  assert.notEqual(status, 0);
  assert.equal(created, null);
  assert.match(stderr, new RegExp(`ghcr\\.io/parcha-ai/agentrun-box:${HASH} is not published`));
  assert.match(stderr, /--from-dockerfile/);
});

test("a registry that fails is a refusal, never a build from the Dockerfile", () => {
  const { status, created, stderr } = build([], { status: 500 });
  assert.notEqual(status, 0);
  assert.equal(created, null);
  assert.match(stderr, /HTTP 500/);
});

test("--from-dockerfile builds from the Dockerfile and reads no registry", () => {
  const { status, created, read, stderr } = build(["--from-dockerfile"], { status: 500 });
  assert.equal(status, 0, stderr);
  assert.deepEqual(read, []);
  assert.equal(created.name, `agentrun-box-${HASH}`);
  assert.deepEqual(created.image, { dockerfile: ["FROM Dockerfile"] });
});

test("--documents and --gpu build from the Dockerfile, which no release publishes for them", () => {
  for (const args of [["--documents"], ["--gpu", "H100"]]) {
    const { status, created, read, stderr } = build(args, { status: 500 });
    assert.equal(status, 0, stderr);
    assert.deepEqual(read, []);
    assert.equal(created.image.dockerfile[0], "FROM Dockerfile");
  }
});

test("--from-dockerfile takes no other flag", () => {
  for (const args of [["--from-dockerfile", "--documents"], ["--from-dockerfile", "--gpu", "H100"]]) {
    const { status, created } = build(args, INDEX);
    assert.notEqual(status, 0);
    assert.equal(created, null);
  }
});
