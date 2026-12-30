// faux-wake-ask.mjs priced on output only ($100 per million tokens), so a request needs room under the run's cap.
export { default } from "./faux-wake-ask.mjs";
export const cost = { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 };
