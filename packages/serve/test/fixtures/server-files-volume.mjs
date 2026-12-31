import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Run the disk program unchanged except for the checkout's mount point.
export function volumeDisk(volume, diskId) {
  return {
    id: diskId,
    async exec({ command, mounts }) {
      assert.deepEqual(mounts, { volume: "" });
      const cmd = command.replace("/mnt/archil/volume", volume);
      const { stdout, stderr } = await promisify(execFile)("/bin/sh", ["-c", cmd]);
      return { stdout, stderr, exitCode: 0 };
    },
  };
}
