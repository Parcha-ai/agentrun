// Only the native paired-device route delivers this source. No public hook or caller-supplied computer id.
import { hasExactFields, BOARD_EVENT_FIELDS } from "./body-fields.js";
import type { PairedComputerRow } from "./store/index.js";
import { closedSchema } from "./trigger-adapter.js";
import { isObject } from "./validate.js";

export const BOARD_CLAP = "board.double_clap";
const EVENT_ID = /^[0-9a-f]{32}$/;
const GAP = { type: "integer", minimum: 140, maximum: 750 };
const PEAK = { type: "integer", minimum: 500, maximum: 32768 };

export const BOARD_EVENT = closedSchema({
  id: { type: "string", pattern: EVENT_ID.source }, type: { const: BOARD_CLAP }, gap_ms: GAP, peak: PEAK,
});

export function isClapBoard(row: PairedComputerRow | undefined): row is PairedComputerRow {
  if (!row || row.revokedAt !== null) return false;
  const { kind, os, groups, device, features } = row.hello;
  return kind === "embedded" && os === "esp-idf" && Array.isArray(groups) && groups.length === 1 && groups[0] === "wasm"
    && isObject(device) && device.maker === "M5Stack" && device.model === "StackChan K151"
    && isObject(features) && features["wasm.mic_event"] === true;
}

function within(value: unknown, bounds: typeof GAP): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= bounds.minimum && value <= bounds.maximum;
}

export type BoardClap = { type: typeof BOARD_CLAP; id: string; gap_ms: number; peak: number };

export function boardClapOf(body: unknown): BoardClap | undefined {
  if (!isObject(body) || !hasExactFields(body, BOARD_EVENT_FIELDS) || body.type !== BOARD_CLAP
    || typeof body.id !== "string" || !EVENT_ID.test(body.id)
    || !within(body.gap_ms, GAP) || !within(body.peak, PEAK)) return;
  return { type: BOARD_CLAP, id: body.id, gap_ms: body.gap_ms, peak: body.peak };
}
