// A run's main artifact (serve's result.artifact, openapi artifact/1): the deliverable the Report tab shows first, and how
// a run file a report embeds is drawn. What names it is the server's (run-artifact.ts); the console only draws it.
import type { Run } from "./v2";

export type RunArtifact = NonNullable<NonNullable<Run["result"]>["artifact"]>;
export type MainArtifact = NonNullable<RunArtifact["main"]>;
export type ArtifactProblem = NonNullable<RunArtifact["problem"]>;

/** How a run file draws inline: a player, an image, a framed page, a PDF, or a card that opens it (anything else). */
export type EmbedKind = "image" | "video" | "audio" | "html" | "pdf" | "file";

/** The image types drawn inline: the ones the server serves as images (file-types.ts). Never SVG: it can carry script. */
const BY_EXTENSION: Record<string, EmbedKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  mp4: "video", webm: "video", mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio",
  html: "html", htm: "html", pdf: "pdf",
};

/** How the run file at `path` draws, by its extension, as serve's file-types reads it. */
export const embedKind = (path: string): EmbedKind => BY_EXTENSION[path.split(".").pop()?.toLowerCase() ?? ""] ?? "file";

/** The main artifact of a completed run when it is one of the run's files (a report held as text is the Report itself). */
export const mainFileOf = (run: Run): (MainArtifact & { path: string }) | undefined => {
  const main = run.status === "completed" ? run.result?.artifact?.main : undefined;
  return main?.path !== undefined && main.kind !== "report" ? (main as MainArtifact & { path: string }) : undefined;
};

/** Why the run's named main artifact is not shown, in words: never another file in its place. */
export function problemWords(problem: ArtifactProblem): string {
  const named = problem.path ? `${problem.path} (its ${problem.field})` : `its ${problem.field}`;
  switch (problem.code) {
    case "unset": return `The run named ${named} as its result, but left it empty.`;
    case "outside_workspace": return `The run named ${named} as its result, but that is not a path in the run's files.`;
    case "input_file": return `The run named ${named} as its result, but that is a file it was handed, not one it made.`;
    case "missing": return `The run named ${named} as its result, but it isn't in the run's files.`;
  }
}

/** The policy an agent's page runs under inside its frame: its own inline script and style, images, media and fonts held
 *  as data, and nothing fetched or sent anywhere (connect-src, form-action), no frame of its own and no base. The frame
 *  page (public/artifact-frame.html) is served under the same policy, and its frame is sandboxed with scripts alone, so the
 *  page has an opaque origin: no cookie, no storage, no reach into the console. */
export const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

/** Assets an agent's page names by a relative path, read in as data: at most this many, each at most this large. */
export const MAX_ASSETS = 100;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

/** The run file a page's relative reference names, read from `from` (the page's folder): ./ and ../ resolved, %-escapes
 *  read, nothing that leaves the run's folder or names a scheme or the server's root. Null when it names none. */
export function pageAsset(href: string, from: string, paths: readonly string[]): string | null {
  const ref = href.trim();
  if (ref === "" || ref.startsWith("/") || ref.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(ref)) return null;
  try {
    const base = from ? `${from.split("/").map(encodeURIComponent).join("/")}/` : "";
    const url = new URL(ref, `file:///${base}`);
    const path = decodeURIComponent(url.pathname.slice(1));
    return paths.includes(path) ? path : null;
  } catch {
    return null;
  }
}

/** An agent's page as its frame runs it: no base, frame, object, embed or refresh; its relative stylesheets, scripts and
 *  images read in from the run's files (`asset`: a stylesheet's or script's text, an image's data URL, or undefined),
 *  every other external one dropped; forms that send nowhere and links that leave nothing but a fragment; and the frame's
 *  policy first in its head. `from` is the page's folder in the run's files. */
export async function framedPage(html: string, from: string, paths: readonly string[], asset: (path: string, as: "text" | "data") => Promise<string | undefined>): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("base, iframe, frame, object, embed, meta[http-equiv]").forEach((node) => node.remove());
  let taken = 0;
  const read = async (ref: string | null, as: "text" | "data") => {
    const path = ref === null ? null : pageAsset(ref, from, paths);
    if (path === null || taken >= MAX_ASSETS) return undefined;
    taken++;
    return asset(path, as).catch(() => undefined);
  };
  for (const link of [...doc.querySelectorAll("link")]) {
    const text = link.relList.contains("stylesheet") ? await read(link.getAttribute("href"), "text") : undefined;
    if (text === undefined) { link.remove(); continue; }
    const style = doc.createElement("style");
    style.textContent = text;
    link.replaceWith(style);
  }
  for (const script of [...doc.querySelectorAll("script[src]")]) {
    const text = await read(script.getAttribute("src"), "text");
    if (text === undefined) { script.remove(); continue; }
    const inline = doc.createElement("script");
    for (const { name, value } of [...script.attributes]) if (!["src", "integrity", "crossorigin"].includes(name)) inline.setAttribute(name, value);
    inline.textContent = text;
    script.replaceWith(inline);
  }
  for (const media of [...doc.querySelectorAll("img[src], video[src], audio[src], source[src], video[poster]")]) {
    for (const attr of ["src", "poster"]) {
      const ref = media.getAttribute(attr);
      if (ref === null || /^data:/i.test(ref)) continue;
      const url = await read(ref, "data");
      if (url === undefined) media.removeAttribute(attr);
      else media.setAttribute(attr, url);
    }
    media.removeAttribute("srcset");
  }
  doc.querySelectorAll("form[action], [formaction]").forEach((node) => { node.removeAttribute("action"); node.removeAttribute("formaction"); });
  doc.querySelectorAll("a[href], area[href]").forEach((link) => { if (!link.getAttribute("href")!.startsWith("#")) link.removeAttribute("href"); });
  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = FRAME_CSP;
  doc.head.prepend(policy);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
