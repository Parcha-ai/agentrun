import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Chip, Input, Picker } from "@/components/ui";
import { ClientError } from "@/lib/clientError";
import { dollars } from "@/lib/format";
import type { FalModel, FalModelsPage, FalModelsQuery, ToolSettings } from "@/lib/v2";

/** fal's catalog categories the listing offers on a server's own fal key (GET /v2/settings/fal/models), in the server's words. */
const CATEGORIES = ["text-to-image", "image-to-image", "text-to-video", "image-to-video", "video-to-video", "audio-to-video", "text-to-audio", "audio-to-audio", "video-to-audio", "text-to-speech", "speech-to-speech", "speech-to-text", "audio-to-text", "video-to-text"];
const EVERY = "__every__";

/** An agent's fal models as its tool settings hold them (`tool_settings.fal.models`): a list of ids. The shape before,
 *  `{id: price}`, is read as its ids: an agent never prices a job, so its prices are not used. */
export function falIdsOf(settings: ToolSettings): string[] {
  const models = (settings.fal as { models?: unknown } | undefined)?.models;
  if (Array.isArray(models)) return models.filter((id): id is string => typeof id === "string");
  if (models && typeof models === "object") return Object.keys(models);
  return [];
}
/** Whether the agent's fal models are still in the shape before, with prices beside the ids. */
export const falPricedBefore = (settings: ToolSettings): boolean => {
  const models = (settings.fal as { models?: unknown } | undefined)?.models;
  return !!models && typeof models === "object" && !Array.isArray(models);
};
/** `settings` with `ids` as the agent's fal models, fal's other settings (its permission) kept; none drops the key. */
export function withFalIds(settings: ToolSettings, ids: readonly string[]): ToolSettings {
  const { models: _old, ...rest } = (settings.fal ?? {}) as Record<string, unknown>;
  const fal = ids.length ? { ...rest, models: [...ids] } : rest;
  const { fal: _gone, ...others } = settings;
  return (Object.keys(fal).length ? { ...others, fal } : others) as ToolSettings;
}

const why = (e: unknown): string => (e instanceof ClientError || e instanceof Error ? e.message : String(e));
/** The price a gateway model's job is held at where the operator sets one, read-only: never the agent's. */
const perJob = (usd: number) => `${dollars(usd)} a job`;

type PartialPage = { number: number; cursor?: string; note: string };
const partialPage = (page: FalModelsPage, number: number, cursor?: string): PartialPage[] =>
  page.route === "direct" && page.note ? [{ number, cursor, note: page.note }] : [];

/** The Tools step's fal models, for an agent that grants `fal`: the models it may make a job on, and the priced models to
 *  pick more from (GET /v2/settings/fal/models). A pick adds an id alone. Each model's price is the server's: fal's list
 *  price for each job's input, priced when it runs (on the model gateway, the operator's price of one job where it sets
 *  one, shown read-only). Nothing here takes a price. `search`: the console's call of the listing. */
export function FalModels({ settings, onChange, search }: {
  settings: ToolSettings; onChange: (next: ToolSettings) => void; search?: (query: FalModelsQuery, signal?: AbortSignal) => Promise<FalModelsPage>;
}) {
  const ids = falIdsOf(settings);
  const before = falPricedBefore(settings);
  const [text, setText] = useState("");
  const [query, setQuery] = useState<FalModelsQuery>({});
  const [found, setFound] = useState<{ page: FalModelsPage; number: number; models: FalModel[]; partial: PartialPage[] } | null>(null);
  // The operator's prices as the listing last answered them, by id: the agent's own models are shown at these.
  const [prices, setPrices] = useState<Map<string, number>>(new Map());
  // The server's route as the listing last answered it, kept while a new search loads or fails: the controls it shows
  // (the category picker on a server's own fal key) stay, so a failed category can be set back to every category.
  const [route, setRoute] = useState<FalModelsPage["route"] | undefined>(undefined);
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
      (page) => {
        if (controller.signal.aborted) return;
        setFound({ page, number: 1, models: page.models, partial: partialPage(page, 1) });
        setRoute(page.route);
        // A search or a category answers part of the operator's list: the prices it names are added to those known.
        if (page.route === "gateway") setPrices((was) => new Map([...(query.q || query.category ? was : []), ...page.models.flatMap((m) => (typeof m.price_usd === "number" ? [[m.id, m.price_usd] as const] : []))]));
      },
      (e: unknown) => { if (!controller.signal.aborted) setFailed(why(e)); },
    );
    return () => controller.abort();
  }, [search, query]);

  // Retrying an earlier page must leave More models at the furthest page reached.
  const readPage = (number: number, cursor?: string) => {
    const controller = listing.current;
    if (!search || more || !controller) return;
    setMore(true);
    setFailed(undefined);
    search(cursor ? { ...query, cursor } : query, controller.signal).then(
      (page) => {
        if (controller.signal.aborted) return;
        setFound((was) => {
          if (!was) return was;
          const partial = partialPage(page, number, cursor);
          return {
            page: number < was.number ? was.page : page,
            number: Math.max(number, was.number),
            partial: [...was.partial.filter((p) => p.number !== number), ...partial].sort((a, b) => a.number - b.number),
            models: [...was.models, ...page.models.filter((m) => !was.models.some((w) => w.id === m.id))],
          };
        });
      },
      (e: unknown) => { if (!controller.signal.aborted) setFailed(why(e)); },
    ).finally(() => { if (!controller.signal.aborted) setMore(false); });
  };
  const set = (next: string[]) => onChange(withFalIds(settings, next));
  const add = (id: string) => { if (!ids.includes(id)) set([...ids, id]); };
  const remove = (id: string) => set(ids.filter((x) => x !== id));

  const gateway = route === "gateway";
  const direct = route === "direct";
  // Which models a job can be made on beyond the listed ones: none on a server's own fal key or with only_listed; on the
  // model gateway, otherwise, any model fal's catalog has that the server can price.
  const onlyListed = (settings.fal as { only_listed?: unknown } | undefined)?.only_listed === true;
  const nowhere = route === "none";
  const held = direct || onlyListed;
  const reach = nowhere
    ? "This server reaches fal neither through a model gateway nor with its own fal key, so its fal tool makes no job here."
    : held
      ? "A model not listed is refused unsent."
      : gateway
        ? "On the model gateway a model not listed is still made when fal's catalog has it and this server can price it, unless the agent holds fal to its listed models (only_listed)."
        : "On a server's own fal key a model not listed is refused unsent; on the model gateway it is made when fal's catalog has it and the server can price it, unless the agent holds fal to its listed models (only_listed).";
  // With no models listed: no job at all where the listed models bind (held), any priceable model on the gateway otherwise.
  const empty = nowhere || held
    ? "This agent lists no fal model, so every fal call is refused. Add one below."
    : gateway
      ? "This agent lists no fal model. On the model gateway its fal tool still makes a job on any model fal's catalog has that this server can price: add the models it may use, and hold it to them (only_listed) to keep it there."
      : "This agent lists no fal model. On a server's own fal key every fal call is refused; on the model gateway its fal tool makes a job on any model fal's catalog has that the server can price, unless it is held to its listed models (only_listed).";

  return (
    <section aria-label="fal models" className="space-y-3">
      <div>
        <p className="caps text-label font-semibold text-muted-foreground">fal · models</p>
        <p className="text-small text-muted-foreground" data-fal-reach>
          The models this agent's fal tool may make a job on. {reach} Each job's price is the server's, never the agent's{found?.page.pricing ? `: ${found.page.pricing}.` : "."}
        </p>
      </div>
      {before && (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <p className="min-w-0 flex-[1_1_16rem] font-mono text-small text-warning-text">This agent's fal models were saved with a price beside each. Those prices are not used: each job is priced by the server.</p>
          <Button type="button" size="xs" onClick={() => set(ids)}>Keep the ids alone</Button>
        </div>
      )}
      {ids.length === 0
        ? <p className="font-mono text-small text-warning-text" role="status" data-fal-empty>{empty}</p>
        : (
          <ul aria-label="This agent's fal models" className="divide-y border bg-card">
            {ids.map((id) => {
              const price = prices.get(id);
              return (
                <li key={id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-listed={id}>
                  <span className="min-w-0 flex-[1_1_16rem] truncate font-mono text-small" title={id}>{id}</span>
                  {gateway && price !== undefined && <Chip tone="plain">{perJob(price)}</Chip>}
                  {gateway && price === undefined && <Chip tone="muted">priced when it runs</Chip>}
                  {direct && <Chip tone="muted">fal's list price</Chip>}
                  <Button type="button" variant="ghost" size="xs" aria-label={`Remove ${id}`} onClick={() => remove(id)}><X aria-hidden /></Button>
                </li>
              );
            })}
          </ul>
        )}
      {search && (
        <div className="space-y-2">
          <form className="flex max-w-3xl flex-wrap items-start gap-2" role="search" aria-label="Search fal models" onSubmit={(e) => { e.preventDefault(); setQuery((q) => ({ ...q, q: text.trim() || undefined })); }}>
            <Input aria-label="Search fal models" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search fal's catalog: flux, veo, kling…" className="min-w-0 flex-[1_1_16rem]" spellCheck={false} autoComplete="off" />
            {(direct || gateway) && (
              <Picker label="Category" small value={query.category ?? EVERY} onChange={(value) => setQuery((q) => ({ ...q, category: value === EVERY ? undefined : value }))}
                options={[{ value: EVERY, label: "Every category" }, ...CATEGORIES.map((c) => ({ value: c, label: c }))]} className="w-48" />
            )}
            <Button type="submit" size="sm" className="h-control-md">Search</Button>
          </form>
          {failed && <p className="font-mono text-small text-destructive-text" role="alert">{failed}</p>}
          {!failed && found === null && <p className="text-small text-muted-foreground" role="status">Reading the models this server prices…</p>}
          {found?.page.route !== "direct" && found?.page.note && <p className="font-mono text-small text-warning-text" role="status">{found.page.note}</p>}
          {found && !found.page.note && !found.partial.length && found.models.length === 0 && <p className="text-small text-muted-foreground" role="status">fal's catalog has no priced image, video or audio model for this search.</p>}
          {found && found.models.length > 0 && (
            <ul aria-label="fal's priced models" className="divide-y border">
              {found.models.map((m) => {
                const listed = ids.includes(m.id);
                return (
                  <li key={m.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-model={m.id}>
                    <div className="min-w-0 flex-[1_1_16rem]">
                      {m.name && <p className="truncate text-small">{m.name}</p>}
                      <p className="truncate font-mono text-label text-muted-foreground" title={m.id}>{m.id}</p>
                    </div>
                    {typeof m.price_usd === "number" ? <Chip tone="plain">{perJob(m.price_usd)}</Chip> : gateway && <Chip tone="muted">priced when it runs</Chip>}
                    {m.featured && <Chip tone="active">featured</Chip>}
                    {m.category && <Chip tone="muted">{m.category}</Chip>}
                    {m.retires_at && <Chip tone="warning" title={m.replacement ? `fal names ${m.replacement} in its place` : undefined}>retires {m.retires_at.slice(0, 10)}</Chip>}
                    <Button type="button" size="xs" disabled={listed} onClick={() => add(m.id)} aria-label={listed ? `${m.id} is listed` : `Add ${m.id}`}>{listed ? "Listed" : <><Plus aria-hidden /> Add</>}</Button>
                  </li>
                );
              })}
            </ul>
          )}
          {found?.partial.map(({ number, cursor, note }) => (
            <div key={number} className="flex flex-wrap items-center gap-2">
              <p className="font-mono text-small text-warning-text" role="status">{note}</p>
              <Button type="button" size="sm" variant="ghost" disabled={more} onClick={() => readPage(number, cursor)}>
                {number === found.number ? "Check this page again" : `Check page ${number} again`}
              </Button>
            </div>
          ))}
          {found?.page.next_cursor && <Button type="button" size="sm" variant="ghost" disabled={more} onClick={() => readPage(found.number + 1, found.page.next_cursor)}>{more ? "Reading…" : "More models"}</Button>}
        </div>
      )}
    </section>
  );
}
