import { Download, ExternalLink, FileText } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { buttonVariants } from "@/components/ui/button";
import { embedKind, framedPage, problemWords, type RunArtifact } from "@/lib/artifact";
import { bytes } from "@/lib/format";
import { cn } from "@/lib/utils";
// RunFiles imports this file's frame; this file reads its words for an unread file only when it renders, so the cycle holds.
import { unshownFile } from "@/components/RunFiles";
import type { RunFile } from "@/lib/v2";

/** Where the frame page is (serve's page.ts ARTIFACT_FRAME): the console's own origin, under its own policy. */
export const ARTIFACT_FRAME_URL = "/artifact-frame.html";

/** A data: URL of `blob`, typed `type`. */
async function dataUrlOf(blob: Blob, type: string): Promise<string> {
  const view = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let at = 0; at < view.length; at += 0x8000) text += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return `data:${type};base64,${btoa(text)}`;
}

/** What a page's frame reads in as data, by extension: images (an SVG among them: as an image, its scripts never run),
 *  media and fonts. */
export const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", aac: "audio/aac", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf", svg: "image/svg+xml", avif: "image/avif" };

/** What the frame reads of the run's files: a file's text (the run's cut read) and a medium's bytes from its route. */
export type FrameReads = { files: readonly RunFile[]; readFile?: (file: RunFile) => Promise<string>; fileUrl?: (path: string) => string | undefined };

/** A run's own HTML page, shown in a sandboxed frame (lib/artifact.ts framedPage, public/artifact-frame.html): an opaque
 *  origin, no script and no network. `html` is the page's text as the run's cut read gave it; `path` is where it is in the
 *  run's files, which its relative stylesheets and images are read from. */
export function ArtifactFrame({ html, path, title, reads, className }: { html: string; path: string; title: string; reads: FrameReads; className?: string }) {
  const [page, setPage] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  // What is read of the run's files, as it is when the page is framed: a poll that hands new functions frames nothing again.
  const read = useRef(reads);
  read.current = reads;
  useEffect(() => {
    const reads = read.current;
    let live = true;
    setPage(null);
    const from = path.split("/").slice(0, -1).join("/");
    const asset = async (at: string, as: "text" | "data") => {
      const file = reads.files.find((f) => f.path === at);
      if (!file || file.size_bytes > 10 * 1024 * 1024) return undefined;
      if (as === "text") return reads.readFile?.(file);
      const url = reads.fileUrl?.(at);
      const type = IMAGE_TYPES[at.split(".").pop()?.toLowerCase() ?? ""];
      if (!url || !type) return undefined;
      const answer = await fetch(url, { credentials: "same-origin" });
      return answer.ok ? dataUrlOf(await answer.blob(), type) : undefined;
    };
    void framedPage(html, from, reads.files.map((f) => f.path), asset).then((framed) => { if (live) setPage(framed); });
    return () => { live = false; };
  }, [html, path]);
  // The frame page says it is ready once it can take the page: sent then, to it alone.
  useEffect(() => {
    if (page === null) return;
    const ready = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || (event.data as { type?: unknown } | null)?.type !== "agentrun-artifact-ready") return;
      frame.current?.contentWindow?.postMessage({ type: "agentrun-artifact-page", html: page, title }, "*");
    };
    window.addEventListener("message", ready);
    return () => window.removeEventListener("message", ready);
  }, [page, title]);
  if (page === null) return <p className="border px-4 py-8 text-center font-mono text-body text-muted-foreground">Preparing the page...</p>;
  return <iframe key={page} ref={frame} title={title} src={ARTIFACT_FRAME_URL} sandbox="allow-scripts" referrerPolicy="no-referrer" className={cn("h-[70vh] min-h-96 w-full border bg-white", className)} data-testid="artifact-frame" />;
}

/** A PDF from the run's file route, shown by the browser's own viewer from its bytes, typed as a PDF whatever the route
 *  said, so it never reads as a page. */
export function PdfView({ src, title }: { src: string; title: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let made: string | undefined;
    let live = true;
    // Closed before its bytes came: the read is stopped, and nothing it would have made is kept.
    const stop = new AbortController();
    fetch(src, { credentials: "same-origin", signal: stop.signal })
      .then((answer) => (answer.ok ? answer.arrayBuffer() : Promise.reject(new Error(String(answer.status)))))
      .then((buffer) => {
        if (!live) return;
        made = URL.createObjectURL(new Blob([buffer], { type: "application/pdf" }));
        setUrl(made);
      })
      .catch(() => live && setFailed(true));
    return () => { live = false; stop.abort(); if (made) URL.revokeObjectURL(made); };
  }, [src]);
  if (failed) return <p className="font-mono text-body text-muted-foreground">This PDF could not be read. Download it to open it.</p>;
  if (url === null) return <p className="font-mono text-body text-muted-foreground">Loading the PDF...</p>;
  return <iframe title={title} src={url} className="h-[70vh] min-h-96 w-full border bg-white" data-testid="artifact-pdf" />;
}

/** A run file offered by its name, size and type: Open (the run's file viewer) and Download (its raw bytes). */
function FileCard({ file, path, title, src, onOpen }: { file?: RunFile; path: string; title: string; src?: string; onOpen?: (file: RunFile) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 border px-4 py-3" data-testid="artifact-card">
      <FileText className="size-5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body">{title}</p>
        <p className="truncate font-mono text-label text-muted-foreground">{path}{file ? ` · ${bytes(file.size_bytes)}` : ""}{file?.content_type ? ` · ${file.content_type}` : ""}</p>
      </div>
      {file && onOpen && <button type="button" className={buttonVariants({ size: "sm", variant: "outline" })} onClick={() => onOpen(file)}><ExternalLink aria-hidden /> Open</button>}
      {src !== undefined && <a href={`${src}?download=1`} download={path.split("/").pop()} className={buttonVariants({ size: "sm" })}><Download aria-hidden /> Download</a>}
    </div>
  );
}

/** The run's main artifact when it is one of its files, drawn by its kind above the report: a video, a sound or an image
 *  plays from the file's route, a page runs in its sandboxed frame, a PDF in the browser's viewer, and anything else (a
 *  deck, a file) is a card. A main artifact the run named that is not shown says why (`problem`), and nothing is drawn in
 *  its place. A report held as text is the Report itself: nothing here. */
export function MainArtifactView({ artifact, reads, onOpen }: { artifact: RunArtifact | undefined; reads: FrameReads; onOpen?: (file: RunFile) => void }) {
  const main = artifact?.main;
  const [html, setHtml] = useState<string | null>(null);
  // Why the page could not be read (too large for the cut read, withheld, the server's error), said where it would be.
  const [unread, setUnread] = useState<string | null>(null);
  const path = main?.path;
  const file = path === undefined ? undefined : reads.files.find((f) => f.path === path);
  const kind = path === undefined ? undefined : embedKind(path);
  const read = useRef(reads);
  read.current = reads;
  // The page's text, read again only when the file is another or has changed (its path, its time), never on a poll alone.
  useEffect(() => {
    setHtml(null);
    setUnread(null);
    const readFile = read.current.readFile;
    if (kind !== "html" || !file || !readFile) return;
    let live = true;
    readFile(file).then((text) => live && setHtml(text), (error: unknown) => {
      if (!live) return;
      setHtml("");
      setUnread(unshownFile(error));
    });
    return () => { live = false; };
  }, [kind, file?.path, file?.modified_at]); // eslint-disable-line react-hooks/exhaustive-deps
  if (artifact?.problem) return <Banner tone="warning" title="The run's result is not shown">{problemWords(artifact.problem)}</Banner>;
  if (!main || path === undefined || main.kind === "report") return null;
  const title = main.title ?? path.split("/").pop()!;
  const src = reads.fileUrl?.(path);
  const label = <p className="caps mb-2 text-label text-muted-foreground" data-testid="artifact-title">{title}</p>;
  const body = ((): ReactNode => {
    if (src !== undefined && kind === "video") return <video src={src} controls playsInline preload="metadata" aria-label={title} className="max-h-[70vh] w-full" data-testid="artifact-video" />;
    if (src !== undefined && kind === "audio") return <audio src={src} controls preload="metadata" aria-label={title} className="w-full" data-testid="artifact-audio" />;
    if (src !== undefined && kind === "image") return <img src={src} alt={title} className="max-h-[70vh] max-w-full object-contain" data-testid="artifact-image" />;
    if (src !== undefined && kind === "pdf") return <PdfView src={src} title={title} />;
    if (kind === "html" && html) return <ArtifactFrame html={html} path={path} title={title} reads={reads} />;
    if (kind === "html" && unread !== null) return <p className="border px-4 py-3 font-mono text-body text-muted-foreground" data-testid="artifact-unread">{unread}</p>;
    if (kind === "html" && html === null && reads.readFile && file) return <p className="border px-4 py-8 text-center font-mono text-body text-muted-foreground">Loading the page...</p>;
    return null;
  })();
  return (
    <section data-testid="main-artifact" data-kind={main.kind}>
      {label}
      {body ?? <FileCard file={file} path={path} title={title} src={src} onOpen={onOpen} />}
      {body && <div className="mt-2"><FileCard file={file} path={path} title={title} src={src} onOpen={onOpen} /></div>}
    </section>
  );
}
