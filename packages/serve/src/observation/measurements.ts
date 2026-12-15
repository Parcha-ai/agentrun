import { OBSERVATION_MEASUREMENT_PREFIX, type Settings } from "../store/store.js";
import { nativeObservationProtocol, type NativeObservationHarness } from "../native/runtimes.js";
import type { ObservationConnector } from "./observer.js";
import { refuse } from "./errors.js";

export type Usage = {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd?: number;
};
const cacheFields = ["cache_read_tokens", "cache_write_tokens"] as const;
type CacheField = typeof cacheFields[number];
type Bucket = Usage & {
  requests: number;
  cost_reports?: number;
  incomplete?: Partial<Record<CacheField, { known: number; missing: number }>>;
};
const roundCost = (value: number) => Math.round(Math.max(0, value) * 1e8) / 1e8;
export type MeasuredDayUsage = Record<string, Record<string, Bucket>>;

export function checkMeasuredFields(event: Record<string, unknown>, harness: NativeObservationHarness) {
  // Old OSS clients deliver sequence-fenced deltas. Only identified Claude reports carry request snapshots.
  if (!Object.hasOwn(event, "usage_id") && !Object.hasOwn(event, "usage_mode")) return;
  const cumulative = nativeObservationProtocol(harness)?.cumulativeRequestUsage === true;
  if (!event.usage || typeof event.usage_id !== "string" || !/^[a-f0-9]{64}$/.test(event.usage_id)
    || (cumulative ? event.usage_mode !== "cumulative_request" : Object.hasOwn(event, "usage_mode")))
    refuse(422, "connector_invalid");
}

type Measurement = { connector_id: string; session_id: string; day: string; usage: Usage };
type Edit<T> = { key: string; was: T | undefined; value: T };

function correctedUsage(previous: Usage, current: Usage): Usage {
  if (previous.model !== current.model) refuse(422, "connector_invalid");
  const result = { ...previous };
  for (const field of ["input_tokens", "output_tokens", ...cacheFields] as const) {
    const count = current[field];
    if (count !== undefined) result[field] = Math.max(previous[field] ?? 0, count);
  }
  if (current.cost_usd !== undefined) result.cost_usd = Math.max(previous.cost_usd ?? 0, current.cost_usd);
  if ((result.cache_read_tokens ?? 0) + (result.cache_write_tokens ?? 0) > result.input_tokens
    || !Number.isSafeInteger(result.input_tokens + result.output_tokens)) refuse(422, "connector_invalid");
  return result;
}

/** Add or remove one complete reading. Keep the known subtotal behind an unavailable cache counter
 * so a later Claude snapshot (or a move to an earlier UTC day) can restore an exact bucket. */
function adjust(days: MeasuredDayUsage, day: string, usage: Usage, sign: 1 | -1) {
  const models = days[day] ??= {};
  const bucket = Object.hasOwn(models, usage.model) ? models[usage.model]! :
    (models[usage.model] = { model: usage.model, input_tokens: 0, output_tokens: 0, requests: 0 });
  bucket.requests += sign;
  if (!bucket.requests) {
    delete models[usage.model];
    if (Object.keys(models).length === 0) delete days[day];
    return;
  }
  bucket.input_tokens += sign * usage.input_tokens;
  bucket.output_tokens += sign * usage.output_tokens;
  if (!Number.isSafeInteger(bucket.input_tokens + bucket.output_tokens)) refuse(409, "connector_token_total_limit");
  if (usage.cost_usd !== undefined) {
    const nextReports = (bucket.cost_reports ?? 0) + sign;
    if (nextReports > 0) {
      bucket.cost_reports = nextReports;
      bucket.cost_usd = roundCost((bucket.cost_usd ?? 0) + sign * usage.cost_usd);
    } else {
      delete bucket.cost_reports;
      delete bucket.cost_usd;
    }
  }
  for (const field of cacheFields) {
    const parts = bucket.incomplete?.[field];
    const known = (parts?.known ?? bucket[field] ?? 0) + sign * (usage[field] ?? 0);
    const missing = (parts?.missing ?? 0) + (usage[field] === undefined ? sign : 0);
    if (missing) {
      (bucket.incomplete ??= {})[field] = { known, missing };
      delete bucket[field];
    } else {
      bucket[field] = known;
      if (bucket.incomplete) delete bucket.incomplete[field];
    }
  }
  if (bucket.incomplete && !Object.keys(bucket.incomplete).length) delete bucket.incomplete;
}

/** The delivery receipt, any logical request it adds/corrects and its first observer's daily totals
 * commit together. Independent store handles that raced on any of these re-read all of them. */
export class MeasurementBatch {
  private readonly connectors = new Map<string, Edit<ObservationConnector>>();
  private readonly receipts = new Map<string, Edit<Measurement>>();

  constructor(private readonly settings: Settings, private readonly connectorKey: (id: string) => string,
    private readonly previous: ObservationConnector, private readonly current: ObservationConnector) {
    this.connectors.set(current.id, { key: connectorKey(current.id), was: previous, value: current });
  }

  *owners() {
    for (const edit of this.connectors.values()) yield edit.value;
  }

  private async owner(id: string) {
    const edit = this.connectors.get(id);
    if (edit) return edit.value;
    const key = this.connectorKey(id);
    const was = await this.settings.get(key) as ObservationConnector | undefined;
    if (!was) refuse(503, "connector_busy");
    const value = structuredClone(was);
    this.connectors.set(id, { key, was, value });
    return value;
  }

  async record(id: string, harness: NativeObservationHarness, usage: Usage, day: string, sessionId: string, cutoff: string) {
    const key = `${OBSERVATION_MEASUREMENT_PREFIX}${harness}.${id}`;
    const draft = this.receipts.get(key);
    const saved = draft?.value ?? await this.settings.get(key) as Measurement | undefined;
    const previous = saved && saved.day >= cutoff ? saved : undefined;
    if (previous && (previous.connector_id !== this.current.id || previous.session_id !== sessionId)) {
      // This observer did report for that day. Its copy is already included in the workspace total.
      (this.current.sessions[sessionId]!.shared_measurement_days ??= {})[day] = true;
    }
    if (previous && nativeObservationProtocol(harness)?.cumulativeRequestUsage !== true) return;
    const next: Measurement = previous
      ? { ...previous, day: day < previous.day ? day : previous.day, usage: correctedUsage(previous.usage, usage) }
      : { connector_id: this.current.id, session_id: sessionId, day, usage };
    if (previous && next.day === previous.day && JSON.stringify(next.usage) === JSON.stringify(previous.usage)) return;
    const owner = await this.owner(next.connector_id);
    const session = owner.sessions[next.session_id];
    if (!session) refuse(503, "connector_busy");
    const days = session.measured_usage_by_day ??= {};
    if (previous) adjust(days, previous.day, previous.usage, -1);
    adjust(days, next.day, next.usage, 1);
    this.receipts.set(key, { key, was: draft ? draft.was : saved, value: next });
  }

  async commit() {
    if (!this.receipts.size) return this.settings.replaceIf(this.connectorKey(this.current.id), this.previous, this.current);
    return this.settings.replaceManyIf([...this.connectors.values(), ...this.receipts.values()]);
  }
}
