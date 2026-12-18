import type { WrappedSharePayload } from "../src/index.js";
import type { WrappedCardPlayer, WrappedCardRenderOptions } from "../src/wall/index.js";

const payload: WrappedSharePayload = {
  schema: "wrapped-share/1",
  year: 2026,
  variant: "type_led",
  work_style: {
    shift: { id: "night", basis: { kind: "hour_band_share", requests: 62, denominator: 100 } },
    role: { id: "multi_harness", basis: { kind: "balanced_harnesses", harnesses: 2, qualifying_sessions: 20 } },
  },
};

const shareOptions: WrappedCardRenderOptions<"share"> = { cardId: "share", format: "portrait", data: payload };
void shareOptions;

const unsafePayload: WrappedSharePayload = {
  ...payload,
  // @ts-expect-error the public payload has no username field
  username: "private-user",
};
void unsafePayload;

const playerShape: WrappedCardPlayer = {
  ready: Promise.resolve(),
  enter: async () => undefined,
  exit: async () => undefined,
  pause: () => undefined,
  resume: () => undefined,
  destroy: () => undefined,
};
void playerShape;
