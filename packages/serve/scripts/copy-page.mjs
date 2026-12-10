// The vendored OpenAPI contract (src/openapi), llms.txt and the computer kinds' skills (src/workspace/kind-skills) are
// plain files; tsc leaves them out, so the build copies them next to the server.
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
cpSync(join(root, "src", "openapi"), join(root, "dist", "openapi"), { recursive: true });
cpSync(join(root, "src", "llms.txt"), join(root, "dist", "llms.txt"));
// Handoff and creation skills travel with the server so a coding agent reads this exact build.
cpSync(join(root, "skills"), join(root, "dist", "skills"), { recursive: true });
// The old learning folder's script (src/learn/legacy/learning.sh): a run's purge still scrubs that folder.
cpSync(join(root, "src", "learn", "legacy", "learning.sh"), join(root, "dist", "learn", "legacy", "learning.sh"));
// The store's Postgres migrations (store/postgres/migrate.ts reads them beside itself).
cpSync(join(root, "src", "store", "postgres", "migrations"), join(root, "dist", "store", "postgres", "migrations"), { recursive: true });
cpSync(join(root, "src", "workspace", "kind-skills"), join(root, "dist", "workspace", "kind-skills"), { recursive: true });

// The console (apps/console), when its own build ran first: its index.html and Vite's assets, never a source map, into
// dist/console, which the server answers at /, with the notices of what it bundles. Without that build the server says
// so there.
const built = join(root, "..", "..", "apps", "console", "dist");
if (existsSync(join(built, "index.html"))) {
  mkdirSync(join(root, "dist", "console"), { recursive: true });
  // Its pages: the console, and the share preview (share.html, served at /share/<run>) when the build has it.
  for (const name of ["index.html", "share.html"].filter((page) => page === "index.html" || existsSync(join(built, page)))) {
    const html = readFileSync(join(built, name), "utf8");
    // The server's CSP (src/page.ts) runs no inline script or style, and the console's paths stay relative to it.
    const problems = [
      [/<script\b(?![^>]*\ssrc\s*=)[^>]*>/i, "an inline <script>"],
      [/<style[\s>]/i, "a <style> block"],
      [/\sstyle\s*=/i, "a style attribute"],
      [/\s(?:src|href)\s*=\s*["']?\//i, "an absolute src or href (the console builds with base './')"],
    ].filter(([pattern]) => pattern.test(html)).map(([, what]) => what);
    if (problems.length) throw new Error(`apps/console/dist/${name} has ${problems.join(", ")}: the server's CSP or path would refuse it`);
    cpSync(join(built, name), join(root, "dist", "console", name));
  }
  // The page a run's own HTML runs inside (public/artifact-frame.html, served at /artifact-frame.html under its own CSP,
  // src/page.ts ARTIFACT_FRAME_CSP): its one inline script is that policy's to allow, so the console's checks above are
  // not its. A console build without it is refused: the Report would frame a page the server does not have.
  const frame = join(built, "artifact-frame.html");
  if (!existsSync(frame)) throw new Error("apps/console/dist has no artifact-frame.html: build apps/console again (its public/ folder holds it)");
  if (/\s(?:src|href)\s*=/i.test(readFileSync(frame, "utf8"))) throw new Error("apps/console/dist/artifact-frame.html loads a file: its CSP loads none");
  cpSync(frame, join(root, "dist", "console", "artifact-frame.html"));
  // The licenses of the third-party code the console bundles (apps/console/third-party-notices.mjs), which NOTICE points
  // to. A console build without them is refused: this package would ship that code without its notices.
  const notices = join(built, "THIRD-PARTY-NOTICES.txt");
  if (!existsSync(notices)) throw new Error("apps/console/dist has no THIRD-PARTY-NOTICES.txt: build apps/console again (its Vite build writes it)");
  cpSync(notices, join(root, "dist", "console", "THIRD-PARTY-NOTICES.txt"));
  if (existsSync(join(built, "assets"))) cpSync(join(built, "assets"), join(root, "dist", "console", "assets"), { recursive: true, filter: (from) => !from.endsWith(".map") });
}
