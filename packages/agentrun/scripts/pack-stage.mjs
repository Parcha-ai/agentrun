// Include the shared Python worker and the hash-pinned dependencies used by release verification.
import { cp, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function connectorFiles(root) {
  const source = join(root, "../../connector");
  const files = [["requirements.txt", join(root, "../../scripts/python-release/connector-smoke-requirements.txt")]];
  for (const name of ["LICENSE", "NOTICE", "PROVENANCE.md"]) files.push([name, join(source, name)]);
  for (const name of (await readdir(join(source, "src/agentrun_connector"))).sort()) {
    if (name.endsWith(".py") || name === "secret_shapes.json") files.push([`agentrun_connector/${name}`, join(source, "src/agentrun_connector", name)]);
  }
  return files;
}

export async function stage(root, out) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  await mkdir(join(out, "connector/agentrun_connector"), { recursive: true });
  for (const name of ["package.json", ...manifest.files.filter(file => file !== "connector")]) {
    await cp(join(root, name), join(out, name), { recursive: true });
  }
  for (const [name, source] of await connectorFiles(root)) await cp(source, join(out, "connector", name));
  return {};
}
