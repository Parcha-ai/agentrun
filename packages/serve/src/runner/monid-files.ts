// The files a monid answer names, saved into the run's files: an endpoint that makes a file (an image, a video) answers
// with a link to monid's own storage that expires, and a run with no shell has no other way to keep it. Each is saved as
// fal's outputs are (fal-gateway.ts), through web_save's one guarded download: the public-address check on every
// redirect, its size cap, its slots, and the file's type read from its bytes.
import { randomUUID } from "node:crypto";
import type { PublicFetchOptions } from "@parcha/pi-browser";
import { clip } from "@parcha/agentrun-web/server";
import type { MonidAnswer } from "../monid.js";
import { extensionFor, MEDIA_DIR, SAVED_EXTENSIONS, type SaveSlots, webSave } from "../web-save.js";
import { FAUX_ENV } from "../model.js";
import { fakeSaveOptions, type WebFake } from "../web-fake.js";
import { fetchOptions } from "../web-run.js";
import type { Workspace } from "../workspace/index.js";
import { answersCutOf, cutDeep, type Redact } from "./redact.js";

/** How a claim's monid answers save their files: the guard's resolver and fetch (the fakes' under faux), and the
 *  runner's download slots. */
export type MonidSave = { readonly guard: () => Promise<Omit<PublicFetchOptions, "maxBytes" | "signal">>; readonly slots?: SaveSlots };

/** A claim's MonidSave: the public guard on its environment `env`, a template eval case's web fake `web` in its place. */
export const monidSaveOf = (env: NodeJS.ProcessEnv, web?: WebFake, slots?: SaveSlots): MonidSave =>
  ({ guard: async () => (web ? fakeSaveOptions(web) : fetchOptions(env, FAUX_ENV)), ...(slots ? { slots } : {}) });

/** The most files one answer saves. */
export const MONID_FILES_MAX = 16;
/** The longest one answer's files take to save, all together: past it, the rest are answered unsaved with their links. */
export const MONID_SAVE_MS = 120_000;
/** How deep in an answer's output, and at how many of its values, a file is looked for. */
const DEPTH_MAX = 6;
const VALUES_MAX = 10_000;
const URL_SHOWN_MAX = 1_000;
const WORDS_SHOWN_MAX = 500;
const TYPE_SHOWN_MAX = 100;
/** monid's run ids as a file's name may carry one: nothing that could turn a path. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

/** `value` as a link to a file on monid's own storage (https, monid.ai or a host under it), else undefined. */
function monidLink(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const { protocol, hostname, port, username, password } = new URL(value);
  return protocol === "https:" && port === "" && !username && !password && (hostname === "monid.ai" || hostname.endsWith(".monid.ai")) ? value : undefined;
}

/** A file an answer names: its link, and the link as it is shown where the two differ. */
export type MonidFile = { readonly url: string; readonly shown?: string; readonly content_type?: string };

/** The files `output` names, each link once, in order: an object's own `download_link` on monid's storage, with the
 *  `content_type` beside it. A link inside a text, under another name or on another host is no file of monid's. */
export function monidFilesOf(output: unknown): MonidFile[] {
  const found = new Map<string, MonidFile>();
  let values = 0;
  const walk = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > DEPTH_MAX) return;
    if (!Array.isArray(value)) {
      const { download_link, content_type } = value as Record<string, unknown>;
      const url = monidLink(download_link);
      if (url && !found.has(url)) found.set(url, { url, ...(typeof content_type === "string" ? { content_type } : {}) });
    }
    for (const item of Object.values(value)) {
      if ((values += 1) > VALUES_MAX) return;
      walk(item, depth + 1);
    }
  };
  walk(output, 0);
  return [...found.values()];
}

/** `answer` as the runner hands it to the run's own process, which saves its files (held.ts monidCall): cut by `cut`, with
 *  the files it names beside it in `files_to_save`. `cut` takes a link's signature with it, and the download needs it, so
 *  each link there is whole unless it shows a value `cut` holds (answersCutOf), and `shown` is the link as cut. The field
 *  is the runner's alone: one in monid's answer is dropped. */
export function handedMonid(answer: unknown, cut: Redact): unknown {
  const { files_to_save: _, ...given } = cutDeep((answer ?? {}) as MonidAnswer, cut);
  const { error, output } = (answer ?? {}) as MonidAnswer;
  const files = error === undefined ? monidFilesOf(output) : [];
  if (!files.length) return given;
  const held = answersCutOf(cut);
  const files_to_save = files.map(({ url, content_type }): MonidFile => {
    const shown = cut(url);
    return { url: held(url) === url ? url : shown, shown, ...(content_type === undefined ? {} : { content_type: cut(content_type) }) };
  });
  return { ...given, files_to_save };
}

/** The files `answer` names, each link shown as `redact` cuts it, whole: a link clipped first could show part of a value. */
export const shownFiles = (answer: MonidAnswer, redact?: Redact): MonidFile[] =>
  monidFilesOf(answer.output).map((file) => (redact ? { ...file, shown: redact(file.url) } : file));

/** `answer` with the files it names saved under media/ in `work`: `saved_files` and, for one that was not, `unsaved_files`
 *  with its link and why, both ahead of the answer's own fields so a cut keeps them. The same `answer` when it names
 *  none. `files`: the ones the runner named (handedMonid), or the answer's own as they are shown (shownFiles). Never throws, and sends monid nothing: the call is paid and answered, whatever becomes of its files. */
export async function withMonidFiles(answer: MonidAnswer, work: () => Workspace, save: MonidSave, signal?: AbortSignal, ms = MONID_SAVE_MS, files: readonly MonidFile[] = monidFilesOf(answer.output)): Promise<MonidAnswer> {
  if (!files.length) return answer;
  const saved: { path: string; bytes: number; content_type: string; url: string }[] = [];
  const unsaved: { url: string; refused?: string; error?: string }[] = [];
  const stem = `monid-${typeof answer.runId === "string" && RUN_ID.test(answer.runId) ? answer.runId : randomUUID()}`;
  const until = Date.now() + ms;
  for (const [n, file] of files.entries()) {
    const url = clip(file.shown ?? file.url, URL_SHOWN_MAX);
    try {
      const extension = extensionFor(file);
      if (n >= MONID_FILES_MAX) unsaved.push({ url, refused: `not saved: one answer saves ${MONID_FILES_MAX} files at most` });
      else if (!SAVED_EXTENSIONS.has(extension)) unsaved.push({ url, refused: "not saved: only images, audio, video and .glb 3D models are saved" });
      else if (signal?.aborted) unsaved.push({ url, error: "not saved: the call was stopped" });
      else if (Date.now() >= until) unsaved.push({ url, error: `not saved: this answer's files took longer than ${ms / 1000} s` });
      else {
        const got = await webSave({ url: file.url, path: `${MEDIA_DIR}/${stem}-${n + 1}.${extension}` }, work(), {
          ...(await save.guard()), httpsOnly: true, timeoutMs: until - Date.now(), bySignature: SAVED_EXTENSIONS,
          ...(signal ? { signal } : {}), ...(save.slots ? { slots: save.slots } : {}),
        });
        if (got.ok) saved.push({ path: got.path, bytes: got.bytes, content_type: clip(got.content_type, TYPE_SHOWN_MAX), url });
        else unsaved.push({ url, ...("refused" in got ? { refused: clip(got.refused, WORDS_SHOWN_MAX) } : { error: clip(got.error, WORDS_SHOWN_MAX) }) });
      }
    } catch (error) {
      unsaved.push({ url, error: clip(`not saved: ${String((error as Error)?.message ?? error)}`, WORDS_SHOWN_MAX) });
    }
  }
  return { ...(saved.length ? { saved_files: saved } : {}), ...(unsaved.length ? { unsaved_files: unsaved } : {}), ...answer };
}
