import { writeFile } from "node:fs/promises";
import { serialize, servedOpenapi, snapshot } from "../test/served-openapi.mjs";

const cleanup = [];
try {
  const { document } = await servedOpenapi({ after: (fn) => cleanup.push(fn) });
  await writeFile(snapshot, serialize(document));
} finally {
  for (const close of cleanup) await close();
}
