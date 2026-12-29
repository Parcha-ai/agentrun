import { Copy, Download, FileText, Folder, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ArtifactFrame, type FrameReads, PdfView } from "@/components/ArtifactView";
import { Button, buttonVariants } from "@/components/ui/button";
import { embedKind } from "@/lib/artifact";
import { bytes, markdown, openLinkedFile, when } from "@/lib/format";
import { problemOf } from "@/lib/client";
import { ClientError } from "@/lib/clientError";
import { cn } from "@/lib/utils";
import type { RunFile, WorkspaceDisk, WorkspaceDiskFiles } from "@/lib/v2";
import { hiddenFile, isMedia, viewKind } from "@/lib/viewing";

type View = "rendered" | "raw";
const VIEWS: { id: View; label: string }[] = [{ id: "rendered", label: "Rendered" }, { id: "raw", label: "Raw" }];

/** Rendered (Markdown, sanitized) or Raw (the file's exact text): a segmented pick, as Mission Control's range is. */
function ViewToggle({ view, onView }: { view: View; onView: (view: View) => void }) {
  return (
    <div className="flex" role="radiogroup" aria-label="View">
      {VIEWS.map((v) => (
        <label key={v.id} className={cn("caps -ml-px cursor-pointer border px-3 py-1.5 text-label first:ml-0 has-[:focus-visible]:outline has-[:focus-visible]:outline-1 has-[:focus-visible]:outline-offset-2", view === v.id ? "relative border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-accent hover:text-foreground")}>
          <input type="radio" name="file-view" value={v.id} checked={view === v.id} onChange={() => onView(v.id)} className="sr-only" />{v.label}
        </label>
      ))}
    </div>
  );
}

/** The files the Files tab lists: all of them, or with `showHidden` off, those outside dot and cache folders
 *  (`hiddenFile`: .git, __pycache__…). The run page's "Files N" tab counts this same list. */
export const listedFiles = (files: RunFile[], showHidden: boolean): RunFile[] => (showHidden ? files : files.filter((f) => !hiddenFile(f.path)));

/** The run's FILES tab: what it wrote, in the server's path order, each opened in the viewer. Files in hidden folders wait
 *  behind "Show hidden"; whether they show is the page's (`showHidden`), so the tab's count and this list agree. `unshown`:
 *  how many the server left out of the list (RunFileList.unshown), said below it. */
/** Where a pane run's files are (RunDetail): its CLI's name, its agent's, and the agent's folder on the workspace disk when
 *  there is one (GET /v2/workspace/disk: the agent's `folder` + `workspace`). */
export type PaneFiles = { name: string; agent: string; folder?: string };

/** The folder a pane run's files are in, to name on its empty Files tab: its agent's folder on the workspace disk
 *  (GET /v2/workspace/disk: the agent's `folder` + `workspace`), and only while that folder holds files. A run does not say
 *  which disk its pane wrote to, so a pane that ran before the workspace had its disk wrote to its agent's own disk, and
 *  the workspace disk's folder holds none of it: no folder is named then. Null with no disk, no folder or no files. */
export async function paneFolderOf(v2: { workspaceDisk: () => Promise<WorkspaceDisk>; workspaceDiskFiles: (under: string) => Promise<WorkspaceDiskFiles> }, agentId: string): Promise<string | null> {
  const at = (await v2.workspaceDisk()).workspace_disk?.agents.find((a) => a.agent_id === agentId)?.folder;
  if (!at) return null;
  const folder = `${at.replace(/\/+$/, "")}/workspace`;
  return (await v2.workspaceDiskFiles(folder)).files.length > 0 ? folder : null;
}

/** A pane run's empty Files tab: a pane works in its agent's folder, shared by every session of the agent and kept after the
 *  run, never in a folder of the run's own, so its files are there and the run lists none. With the folder known, the
 *  commands that list and read it, and the Workspace page's disk. */
function PaneFilesNote({ pane }: { pane: PaneFiles }) {
  return (
    <div className="border px-4 py-6 text-body text-muted-foreground">
      <p>This run is a session in {pane.name}. It works in {pane.agent}'s folder, which every session of the agent shares and which stays after the run, so its files are there, not listed here.</p>
      {pane.folder && (
        <p className="mt-3">
          List them with <code className="font-mono text-foreground">agentrun fs ls --under {pane.folder}</code> and read one with <code className="font-mono text-foreground">agentrun fs cat {pane.folder}/FILE</code>, or open the disk on the <a href="#/settings/workspace" className="underline underline-offset-2 hover:text-foreground">Workspace</a> page.
        </p>
      )}
    </div>
  );
}

export function RunFiles({ files, unshown = 0, onOpen, showHidden, onShowHidden, pane }: { files: RunFile[]; unshown?: number; onOpen: (file: RunFile) => void; showHidden: boolean; onShowHidden: (show: boolean) => void; pane?: PaneFiles }) {
  const hidden = files.filter((f) => hiddenFile(f.path)).length;
  const listed = listedFiles(files, showHidden);
  const total = listed.reduce((n, f) => n + f.size_bytes, 0);
  return (
    <section>
      <div className="mb-2 flex items-center gap-3">
        <p className="caps flex items-center gap-2 text-label text-muted-foreground"><Folder className="size-3.5" aria-hidden /> Files · {listed.length} {listed.length === 1 ? "file" : "files"} ({bytes(total)})</p>
        {hidden > 0 && (
          <button type="button" className="caps ml-auto text-label text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" aria-pressed={showHidden} onClick={() => onShowHidden(!showHidden)}>
            {showHidden ? "Hide" : "Show"} {hidden} hidden
          </button>
        )}
      </div>
      {listed.length === 0 && pane && !hidden ? (
        <PaneFilesNote pane={pane} />
      ) : listed.length === 0 ? (
        <p className="border px-4 py-8 text-center font-mono text-body text-muted-foreground">{hidden ? `Only files in hidden folders (${hidden}).` : unshown ? "No file of this run is shown." : "This run wrote no files."}</p>
      ) : (
        <ul className="border">
          {listed.map((f) => (
            <li key={f.path} className="border-b last:border-b-0">
              <button type="button" onClick={() => onOpen(f)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-accent">
                <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-body">{f.path}</span>
                <span className="hidden font-mono text-label text-muted-foreground sm:inline">{when(f.modified_at)}</span>
                <span className="font-mono text-label text-muted-foreground">{bytes(f.size_bytes)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {unshown > 0 && (
        <p className="mt-2 text-label text-muted-foreground">{unshown === 1 ? "1 file isn't shown: its name holds a key, or it was made after a key was found in this run's files." : `${unshown} files aren't shown: their names hold a key, or they were made after a key was found in this run's files.`}</p>
      )}
    </section>
  );
}

/** The file viewer: the file's name, Copy, Download and its characters. Text and Markdown show here, Rendered (Markdown,
 *  sanitized) or Raw (the exact text, each line its own, in monospace): a Markdown file opens Rendered, any other text
 *  Raw, and the toggle switches either. Rendered, a link to another of the run's `files`, read from this file's folder,
 *  opens that one with `onOpen`. An image, a video or a sound shows from `src`, the file's URL on the run's file route
 *  (never read as text), and Download fetches that URL as an attachment. Anything else, and media with no `src`, is
 *  offered as a download only. */
/** Why the viewer shows no text of a run's file its read refused (RunDetail's readFile, the run's cut read: run-reads-over-store
 *  cutRunFile). 403: the file holds a value the run's cut withholds whole (or the run is withheld), and the viewer says so
 *  and no more: it never points at the raw bytes as a way round. 413 (over the cut read's size), 415 (not UTF-8 text) or
 *  503 (the cut took too long): the file is not shown here, and its Download gives its raw bytes. Anything else: the
 *  read's own words. */
export function unshownFile(error: unknown): string {
  const status = error instanceof ClientError ? error.status : undefined;
  if (status === 403) return "This file holds a value that is withheld, so it is not shown.";
  if (status === 413 || status === 415 || status === 503) return "This file isn't shown here: it can't be read with this run's secrets cut. Download gives its raw bytes.";
  return `This file could not be read: ${problemOf(error)}`;
}

/** No files: one array, so a page's frame reads the same list from one render to the next. */
const NO_FILES: RunFile[] = [];

export function ArtifactViewer({ file, text, notice, onClose, files = NO_FILES, onOpen, src, reads }: { file: RunFile; text: string | null; notice?: string; onClose: () => void; files?: RunFile[]; onOpen?: (file: RunFile) => void; src?: string;
  /** What a page's frame reads of the run's files (its stylesheets and images): with it, an HTML file opens
   *  Rendered, run in its sandboxed frame (ArtifactFrame); without, as its text. */
  reads?: FrameReads }) {
  const [copied, setCopied] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  // A native modal dialog: focus moves in and stays in, the page behind is inert, Escape closes it, and focus goes back
  // to what opened it on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const d = dialog.current;
    if (d && !d.open) d.showModal?.();
    return () => { d?.open && d.close(); opener?.focus?.(); };
  }, []);
  // A link in a Markdown file can open another file in this viewer: Copied belongs to the file it was said of.
  useEffect(() => setCopied(false), [file.path]);
  // The dimmed area around the file is the dialog itself (the file's panel sits inside it): a click that starts and ends
  // there closes it, as the console's other overlays do. One that starts or ends inside keeps it: a drag either way sends
  // its click to the dialog (the nearest element both ends are in), so where the press and the release were is checked.
  const pressedOutside = useRef(false);
  const releasedOutside = useRef(false);
  const kind = viewKind(file);
  const media = isMedia(kind) && src !== undefined ? kind : undefined;
  const textual = kind === "markdown" || kind === "text";
  // A page renders in its frame (with what it reads of the run's files), a PDF in the browser's viewer from its route.
  const page = embedKind(file.path) === "html" && reads !== undefined;
  const pdf = embedKind(file.path) === "pdf" && src !== undefined;
  const renders = kind === "markdown" || page;
  const [view, setView] = useState<View>(renders ? "rendered" : "raw");
  // A link can move this viewer to another file: that file starts as its own kind does, not as the last one was left.
  useEffect(() => setView(renders ? "rendered" : "raw"), [file.path]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = openLinkedFile((path) => { const f = files.find((x) => x.path === path); if (f) onOpen?.(f); });
  const download = () => {
    if (text === null) return;
    const url = URL.createObjectURL(new Blob([text], { type: file.content_type ?? "application/octet-stream" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: file.path.split("/").pop() });
    a.click(); URL.revokeObjectURL(url);
  };
  return (
    <dialog ref={dialog} aria-label={file.path} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => { pressedOutside.current = e.target === e.currentTarget; }}
      onMouseUp={(e) => { releasedOutside.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedOutside.current && releasedOutside.current && e.target === e.currentTarget) onClose(); pressedOutside.current = releasedOutside.current = false; }}
      className="m-0 h-full max-h-none w-full max-w-none border-0 bg-transparent p-0 text-foreground backdrop:bg-overlay/60 md:p-8">
      <div className="mx-auto flex h-full w-full max-w-5xl flex-col border bg-background">
        {/* On a phone the toggle takes a row of its own under the rest, so Copy and Download stay on screen. */}
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5">
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close"><X aria-hidden /></Button>
          <FileText className="size-4 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-mono text-body">{file.path}</span>
          {textual && <div className="order-last basis-full sm:order-none sm:basis-auto"><ViewToggle view={view} onView={setView} /></div>}
          <Button size="sm" disabled={text === null || media !== undefined} onClick={async () => { if (text !== null) { await navigator.clipboard?.writeText(text); setCopied(true); } }}><Copy aria-hidden /> {copied ? "Copied" : "Copy"}</Button>
          {/* The file's own route, its raw bytes: the viewer shows it cut (the run's cut read), the download is the owner's act. */}
          {src !== undefined ? <a href={`${src}?download=1`} download={file.path.split("/").pop()} className={buttonVariants({ size: "sm" })}><Download aria-hidden /> Download</a>
            : <Button size="sm" disabled={text === null} onClick={download}><Download aria-hidden /> Download</Button>}
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-6 py-8 md:px-16">
          {media === "image" ? <img src={src} alt={file.path} className="mx-auto max-h-full max-w-full object-contain" />
            : media === "video" ? <video src={src} controls playsInline preload="metadata" aria-label={file.path} className="mx-auto max-h-full max-w-full" />
            : media === "audio" ? <audio src={src} controls preload="metadata" aria-label={file.path} className="mx-auto w-full max-w-xl" />
            : pdf ? <PdfView src={src!} title={file.path} />
            : notice !== undefined ? <p className="font-mono text-body text-muted-foreground">{notice}</p>
            : text === null ? <p className="font-mono text-body text-muted-foreground">Loading the file...</p>
            : !textual ? <p className="font-mono text-body text-muted-foreground">This file type is not shown here. Download it to open it.</p>
            : view === "rendered" && page ? <ArtifactFrame html={text} path={file.path} title={file.path} reads={reads!} className="h-full" />
            : view === "rendered" ? <article className="report mx-auto max-w-3xl" onClick={open}
                dangerouslySetInnerHTML={{ __html: markdown(text, onOpen && { paths: files.map((f) => f.path), from: file.path.split("/").slice(0, -1).join("/") }) }} />
            : <pre className="whitespace-pre-wrap break-words font-mono text-small leading-[1.8]">{text}</pre>}
        </div>
        <footer className="border-t px-4 py-2 font-mono text-label text-muted-foreground">File · {media ? bytes(file.size_bytes) : text === null ? "..." : `${text.length.toLocaleString("en-US")} characters`} · {file.content_type ?? "unknown type"}</footer>
      </div>
    </dialog>
  );
}
