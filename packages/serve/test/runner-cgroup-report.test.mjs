// What the runner's own cgroup lets it do, said once at its start (runner/cgroup-report.ts): each run could have a cgroup
// of its own only on cgroup v2, with the runner's cgroup writable, its cgroup.subtree_control writable and the memory
// controller there. Read only: the facts come from /proc/self/cgroup, cgroup.controllers and access(2) with W_OK, and
// any fact that cannot be read is false.
import assert from "node:assert/strict";
import { test } from "node:test";

const { cgroupReport, cgroupFields } = await import("../dist/runner/cgroup-report.js");

const ROOT = "/sys/fs/cgroup";

/** A cgroup mount whose files are `files` (path -> text) and whose writable paths are `writable`, for a process whose
 *  /proc/self/cgroup is `membership`. Every path asked is recorded. */
function mount({ files = {}, writable = [], membership }) {
  const asked = [];
  return {
    asked,
    report: () =>
      cgroupReport(
        ROOT,
        (path) => {
          asked.push(`read ${path}`);
          if (!(path in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return files[path];
        },
        (path) => (asked.push(`access ${path}`), writable.includes(path)),
        () => {
          if (membership === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return membership;
        },
      ),
  };
}

test("an unprivileged container's cgroup v2 (its namespace's root, the mount read-only) lets no run have a cgroup of its own", () => {
  const { report } = mount({ membership: "0::/\n", files: { [`${ROOT}/cgroup.controllers`]: "cpuset cpu io memory pids\n" } });
  assert.deepEqual(report(), { version: "v2", dir: "/", writable: false, subtreeControl: false, controllers: ["cpuset", "cpu", "io", "memory", "pids"], delegable: false });
});

test("a delegated cgroup v2 subtree (the runner's cgroup and its subtree_control writable, memory there) lets each run have one", () => {
  const dir = `${ROOT}/kubepods/pod1/runner`;
  const { report, asked } = mount({
    membership: "0::/kubepods/pod1/runner\n",
    files: { [`${dir}/cgroup.controllers`]: "memory pids" },
    writable: [dir, `${dir}/cgroup.subtree_control`],
  });
  const said = report();
  assert.deepEqual(said, { version: "v2", dir: "/kubepods/pod1/runner", writable: true, subtreeControl: true, controllers: ["memory", "pids"], delegable: true });
  assert.deepEqual(asked, [`read ${dir}/cgroup.controllers`, `access ${dir}`, `access ${dir}/cgroup.subtree_control`], "its controllers read, then access(2) on the cgroup and its subtree_control: nothing written");
});

test("each of the three is needed: a cgroup not writable, a subtree_control not writable, or no memory controller says not delegable", () => {
  const dir = `${ROOT}/r`;
  const of = (writable, controllers = "memory pids") => mount({ membership: "0::/r", files: { [`${dir}/cgroup.controllers`]: controllers }, writable }).report();
  assert.equal(of([`${dir}/cgroup.subtree_control`]).delegable, false, "the cgroup itself not writable");
  assert.equal(of([dir]).delegable, false, "subtree_control not writable");
  assert.equal(of([dir, `${dir}/cgroup.subtree_control`], "cpu pids").delegable, false, "no memory controller");
});

test("cgroup v1, or no membership to read, is said as such and never delegable", () => {
  const v1 = mount({ membership: "12:memory:/docker/abc\n11:pids:/docker/abc\n" }).report();
  assert.deepEqual(v1, { version: "v1", dir: "/docker/abc", writable: false, subtreeControl: false, controllers: ["memory", "pids"], delegable: false });
  // v1 without the memory controller is still v1: any controller's hierarchy says it, a named one's name left out.
  const bare = mount({ membership: "4:pids:/docker/def\n3:cpu,cpuacct:/docker/def\n1:name=systemd:/docker/def\n" }).report();
  assert.deepEqual(bare, { version: "v1", dir: "/docker/def", writable: false, subtreeControl: false, controllers: ["pids", "cpu", "cpuacct"], delegable: false });
  const none = mount({ membership: undefined }).report();
  assert.equal(none.version, "none");
  assert.equal(none.delegable, false);
  // A unified line whose controllers file cannot be read (no mount there) says nothing of v2.
  assert.equal(mount({ membership: "0::/\n" }).report().version, "none");
});

test("its log fields: each fact as a word, the controllers as a comma list", () => {
  assert.deepEqual(cgroupFields({ version: "v2", dir: "/", writable: false, subtreeControl: false, controllers: ["memory", "pids"], delegable: false }), {
    version: "v2",
    dir: "/",
    writable: "false",
    subtree_control: "false",
    controllers: "memory,pids",
    delegable: "false",
  });
  assert.equal(cgroupFields({ version: "none", dir: "/", writable: false, subtreeControl: false, controllers: [], delegable: false }).controllers, "none");
});

test("on this machine it reads without throwing", () => {
  const said = cgroupReport();
  assert.ok(["v2", "v1", "none"].includes(said.version), JSON.stringify(said));
  assert.equal(typeof said.delegable, "boolean");
});
