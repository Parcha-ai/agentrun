// A host's pause of a run (POST /runs/{id}/stop?pause=): its turn ends as at any stop, and the run waits, no process of
// it left, for what the pause names. Nobody stopped it, so its wakes stand, a lead's workers work on, and it reads as
// waiting. What says so is the stop's own command, until a message goes on after it or somebody stops the run for good.

/** What a run may be paused for. `question`: its person's answer. */
export const PAUSES = ["question"] as const;
export type PausedFor = (typeof PAUSES)[number];
export const isPause = (value: unknown): value is PausedFor => (PAUSES as readonly unknown[]).includes(value);

export type StopRow = { readonly id: number; readonly kind: string; readonly body: unknown; readonly refused?: string | null };
/** Whether a stop with `body` is the run's host's alone (`by_host`): no person's, no team's, and no pause. */
export const byHostAlone = (body: unknown): boolean => {
  const { by_host, by_team, pause } = (body ?? {}) as { by_host?: unknown; by_team?: unknown; pause?: unknown };
  return by_host === true && by_team !== true && pause === undefined;
};
/** A message goes on after any stop. A raise goes past an ordinary stop but cannot answer a paused question. */
export function stopsStanding(commands: readonly StopRow[]): readonly StopRow[] {
  const opened = commands.findLast(({ kind, refused }) => kind === "steer" && !refused)?.id ?? 0;
  const raised = commands.findLast(({ kind, refused }) => kind === "raise" && !refused)?.id ?? 0;
  return commands.filter(({ id, kind, body }) => kind === "stop" && id > opened && (body as { went_on?: unknown } | null)?.went_on !== true
    && (id > raised || isPause((body as { pause?: unknown } | null)?.pause)));
}

/** When the run went on after its host's newest pause, of its command rows: no time yet (Infinity) while it is paused,
 *  undefined when it never was. */
export function heldUntil(commands: readonly (StopRow & { readonly createdAt: number })[]): number | undefined {
  const pause = commands.findLast(({ kind, body, refused }) => kind === "stop" && !refused && isPause((body as { pause?: unknown } | null)?.pause));
  return pause && (commands.find(({ id, kind, refused }) => id > pause.id && kind === "steer" && !refused)?.createdAt ?? Infinity);
}

/** Whether a run's `pending` is a question to its person: an open one, or the one its host paused it at. */
export const asksQuestion = (pending: unknown): boolean => {
  const { kind, pause } = (pending ?? {}) as { kind?: unknown; pause?: unknown };
  return kind === "question" || (kind === "stopped" && pause === "question");
};

/** pausedFor of a run by its row too: one cancelled at its pause waits for nothing, and no command of it says so. */
export const pausedRun = ({ state, outcome }: { readonly state: string; readonly outcome?: string | null }, commands: readonly StopRow[]): PausedFor | undefined =>
  state === "stopped" && outcome !== "cancelled" ? pausedFor(commands) : undefined;

/** What a run whose turn is stopped waits for by its host's pause, of its command rows: every stop that nothing went on
 *  after is that pause, and one of them reached its turn. */
export function pausedFor(commands: readonly StopRow[]): PausedFor | undefined {
  const stops = stopsStanding(commands);
  const named = stops.map(({ body }) => (body as { pause?: unknown } | null)?.pause);
  const [pause] = named;
  return isPause(pause) && named.every((one) => one === pause) && stops.some(({ refused }) => !refused) ? pause : undefined;
}
