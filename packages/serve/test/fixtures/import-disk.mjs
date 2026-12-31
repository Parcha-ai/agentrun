// The two mounted folders live for the test, including after an interrupted command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeArchilDisk } from "./archil-fake.mjs";

// An unprivileged local process stands in for the mounted user.
export const localOwner = process.getuid() || 2510;

export class ImportDisk extends FakeArchilDisk {
  requests = [];
  constructor(t, disks, id) {
    super();
    this.id = id;
    this.disks = disks;
    this.root = mkdtempSync(join(tmpdir(), "import-"));
    t.after(() => rmSync(this.root, { recursive: true, force: true }));
  }

  async putObject(key, bytes) {
    await super.putObject(key, bytes);
    const path = join(this.root, key);
    if (key.endsWith("/")) return mkdirSync(path, { recursive: true });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }

  async createObject(key, body) {
    if (!key.endsWith("/")) return super.createObject(key, body);
    const path = join(this.root, key);
    if (existsSync(path)) return false;
    await this.putObject(key, body);
    return true;
  }

  async importExec(request) {
    this.requests.push(request);
    const { source, target } = request.disks;
    const old = source && join(this.disks.get(source.disk).root, source.subdirectory);
    const dest = join(this.root, target?.subdirectory ?? "absent");
    if ((source && !existsSync(old)) || (target && !existsSync(dest))) {
      throw Object.assign(new Error("the configured subdirectory does not exist"), { status: 400 });
    }

    assert.match(request.command, / 2510 [A-Za-z0-9+/=]+ 2>\/dev\/null$/);
    const command = request.command.replaceAll("/mnt/archil/source", old ?? join(this.root, "absent")).replaceAll("/mnt/archil/target", dest)
      .replace(" 2510 ", " " + localOwner + " ");
    const { stdout, stderr, status } = spawnSync("/bin/sh", ["-c", this.beforeRun?.(command) ?? command], { encoding: "utf8", env: {}, timeout: 30_000 });
    return { exitCode: status, stdout, stderr };
  }
}
