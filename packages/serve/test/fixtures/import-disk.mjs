// The mounted folders live for the test, including after an interrupted command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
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
    if (!existsSync(dirname(path))) throw Object.assign(new Error("NoSuchKey"), { status: 404 });
    await this.putObject(key, body);
    return true;
  }

  /** The file API lists what the mounted programs wrote, and its deletes reach the mounted folder. */
  async listPage(prefix, options) {
    for (const entry of readdirSync(this.root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name), key = path.slice(this.root.length + 1);
      if (entry.isDirectory()) this.dirs.add(key);
      else if (entry.isSymbolicLink()) this.links.set(key, readlinkSync(path));
      else if (entry.isFile() && !this.files.has(key)) this.files.set(key, readFileSync(path));
    }
    return super.listPage(prefix, options);
  }

  async deleteObject(key) {
    await super.deleteObject(key);
    const path = join(this.root, key);
    if (!key.endsWith("/")) rmSync(path, { force: true });
    else if (existsSync(path)) rmdirSync(path);
  }

  async importExec(request) {
    this.requests.push(request);
    assert.match(request.command, / 2510 [A-Za-z0-9+/=]+ 2>\/dev\/null$/);
    let command = request.command.replace(" 2510 ", " " + localOwner + " ");
    for (const name of ["source", "target", "record_source", "record_target"]) {
      const mount = request.disks[name];
      const folder = mount ? join(this.disks.get(mount.disk).root, mount.subdirectory) : join(this.root, "absent");
      if (mount && !existsSync(folder)) {
        throw Object.assign(new Error("the configured subdirectory does not exist"), { status: 400 });
      }
      command = command.replaceAll("/mnt/archil/" + name, folder);
    }
    // Give the import command its full page budget before the test stops the shell.
    const { stdout, stderr, status } = spawnSync("/bin/sh", ["-c", this.beforeRun?.(command) ?? command], { encoding: "utf8", env: {}, maxBuffer: 4 * 1024 * 1024, timeout: 120_000 });
    return { exitCode: status, stdout, stderr };
  }
}
