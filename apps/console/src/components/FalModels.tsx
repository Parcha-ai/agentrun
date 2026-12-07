import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Chip, Input, Picker } from "@/components/ui";
import { ClientError } from "@/lib/clientError";
import type { FalModel, FalModelsPage, FalModelsQuery, ToolSettings } from "@/lib/v2";

/** fal's catalog categories the listing offers (GET /v2/settings/fal/models), in the server's words. */
const CATEGORIES = ["text-to-image", "image-to-image", "text-to-video", "image-to-video", "video-to-video", "audio-to-video", "text-to-audio", "audio-to-audio", "video-to-audio", "text-to-speech", "speech-to-speech", "speech-to-text", "audio-to-text", "video-to-text"];
const EVERY = "__every__";

/** An agent's fal models as its tool settings hold them (`tool_settings.fal.models`): id to the price of one job, or null
 *  while a picked model has no price typed (the save refuses it, in the server's words). */
export type FalPrices = Record<string, number | null>;
export const falPricesOf = (settings: ToolSettings): FalPrices => ({ ...((settings.fal as { models?: FalPrices } | undefined)?.models ?? {}) });
/** `settings` with `models` as the agent's fal models, fal's other settings (its permission) kept; none drops the key. */
export function withFalPrices(settings: ToolSettings, models: FalPrices): ToolSettings {
  const { models: _old, ...rest } = (settings.fal ?? {}) as Record<string, unknown>;
  const fal = Object.keys(models).length ? { ...rest, models } : rest;
  const { fal: _gone, ...others } = settings;
  return (Object.keys(fal).length ? { ...others, fal } : others) as ToolSettings;
}

const why = (e: unknown): string => (e instanceof ClientError || e instanceof Error ? e.message : String(e));

/** The Tools step's fal models, for an agent that grants `fal`: the models it may make a job on, each with the price of
 *  one job, and fal's own catalog to pick more from (a short featured order first, then a search by name or a category).
 *  A pick adds the id alone: the price is the owner's to type, as the server suggests none. `search`: the console's
 *  call of GET /v2/settings/fal/models. */
export function FalModels({ settings, onChange, search }: {
  settings: ToolSettings; onChange: (next: ToolSettings) => void; search?: (query: FalModelsQuery, signal?: AbortSignal) => Promise<FalModelsPage>;
}) {
  const prices = falPricesOf(settings);
  const ids = Object.keys(prices);
  // The typed text of each price, so "0." or "" can be typed on the way to a number.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [text, setText] = useState("");
  const [query, setQuery] = useState<FalModelsQuery>({});
  const [found, setFound] = useState<{ models: FalModel[]; next?: string } | null>(null);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const [more, setMore] = useState(false);
  // The listing's own requests: a new query aborts them all, so no answer of an older query lands on the new one.
  const listing = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    listing.current = controller;
    setFound(null);
    setFailed(undefined);
    setMore(false);
    search(query, controller.signal).then(
      (page) => { if (!controller.signal.aborted) setFound({ models: page.models, ...(page.next_cursor ? { next: page.next_cursor } : {}) }); },
      (e: unknown) => { if (!controller.signal.aborted) setFailed(why(e)); },
    );
    return () => controller.abort();
  }, [search, query]);

  const nextPage = () => {
    const controller = listing.current;
    if (!search || !found?.next || !controller) return;
    setMore(true);
    setFailed(undefined);
    search({ ...query, cursor: found.next }, controller.signal).then(
      (page) => { if (!controller.signal.aborted) setFound((was) => ({ models: [...(was?.models ?? []), ...page.models.filter((m) => !was?.models.some((w) => w.id === m.id))], ...(page.next_cursor ? { next: page.next_cursor } : {}) })); },
      (e: unknown) => { if (!controller.signal.aborted) setFailed(why(e)); },
    ).finally(() => { if (!controller.signal.aborted) setMore(false); });
  };
  const set = (next: FalPrices) => onChange(withFalPrices(settings, next));
  const add = (id: string) => { if (!(id in prices)) set({ ...prices, [id]: null }); };
  const remove = (id: string) => { const { [id]: _gone, ...rest } = prices; set(rest); setTyped(({ [id]: _t, ...t }) => t); };
  const price = (id: string, value: string) => {
    setTyped((t) => ({ ...t, [id]: value }));
    const n = value.trim() === "" ? Number.NaN : Number(value);
    set({ ...prices, [id]: Number.isFinite(n) ? n : null });
  };

  return (
    <section aria-label="fal models" className="space-y-3">
      <div>
        <p className="caps text-label font-semibold text-muted-foreground">fal · models</p>
        <p className="text-small text-muted-foreground">The models this agent's fal tool may make a job on, each with the price of one job in USD: what your model gateway charges for its route, or, on a server with its own fal key, a guide (each job is held at fal's price for its own input). A model not listed is refused unsent.</p>
      </div>
      {ids.length === 0
        ? <p className="font-mono text-small text-warning-text" role="status">This agent lists no fal model, so every fal call is refused. Add one below.</p>
        : (
          <ul aria-label="This agent's fal models" className="divide-y border bg-card">
            {ids.map((id) => (
              <li key={id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="min-w-0 flex-[1_1_16rem] truncate font-mono text-small" title={id}>{id}</span>
                <span className="font-mono text-small text-muted-foreground">$</span>
                <Input aria-label={`Price of one ${id} job in USD`} inputMode="decimal" value={typed[id] ?? (prices[id] === null ? "" : String(prices[id]))} placeholder="price"
                  onChange={(e) => price(id, e.target.value)} aria-invalid={prices[id] === null ? true : undefined} className="w-28" />
                <Button type="button" variant="ghost" size="xs" aria-label={`Remove ${id}`} onClick={() => remove(id)}><X aria-hidden /></Button>
                {prices[id] === null && <p className="basis-full font-mono text-small text-destructive-text">Type the price of one job: the save refuses a model with none.</p>}
              </li>
            ))}
          </ul>
        )}
      {search && (
        <div className="space-y-2">
          <form className="flex max-w-3xl flex-wrap items-start gap-2" role="search" aria-label="Search fal's models" onSubmit={(e) => { e.preventDefault(); setQuery((q) => ({ ...q, q: text.trim() || undefined })); }}>
            <Input aria-label="Search fal's models" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search fal's catalog: flux, veo, kling…" className="min-w-0 flex-[1_1_16rem]" spellCheck={false} autoComplete="off" />
            <Picker label="Category" small value={query.category ?? EVERY} onChange={(value) => setQuery((q) => ({ ...q, category: value === EVERY ? undefined : value }))}
              options={[{ value: EVERY, label: "Every category" }, ...CATEGORIES.map((c) => ({ value: c, label: c }))]} className="w-48" />
            <Button type="submit" size="sm" className="h-control-md">Search</Button>
          </form>
          {failed && <p className="font-mono text-small text-destructive-text" role="alert">{failed}</p>}
          {!failed && found === null && <p className="text-small text-muted-foreground" role="status">Reading fal's catalog…</p>}
          {found && found.models.length === 0 && <p className="text-small text-muted-foreground" role="status">fal's catalog has no image, video or audio model for this search.</p>}
          {found && found.models.length > 0 && (
            <ul aria-label="fal's models" className="divide-y border">
              {found.models.map((m) => {
                const listed = m.id in prices;
                return (
                  <li key={m.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-model={m.id}>
                    <div className="min-w-0 flex-[1_1_16rem]">
                      <p className="truncate text-small">{m.name}</p>
                      <p className="truncate font-mono text-label text-muted-foreground" title={m.id}>{m.id}</p>
                    </div>
                    {m.featured && <Chip tone="active">featured</Chip>}
                    <Chip tone="muted">{m.category}</Chip>
                    {m.retires_at && <Chip tone="warning" title={m.replacement ? `fal names ${m.replacement} in its place` : undefined}>retires {m.retires_at.slice(0, 10)}</Chip>}
                    <Button type="button" size="xs" disabled={listed} onClick={() => add(m.id)} aria-label={listed ? `${m.id} is listed` : `Add ${m.id}`}>{listed ? "Listed" : <><Plus aria-hidden /> Add</>}</Button>
                  </li>
                );
              })}
            </ul>
          )}
          {found?.next && <Button type="button" size="sm" variant="ghost" disabled={more} onClick={nextPage}>{more ? "Reading…" : "More models"}</Button>}
        </div>
      )}
    </section>
  );
}
