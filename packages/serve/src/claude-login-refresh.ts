import { isDeepStrictEqual } from "node:util";
import type { claudeLoginSetting, loginOf } from "./claude-login.js";
import { ApiError } from "./errors.js";
import { logLine } from "./print.js";

type Login = ReturnType<typeof loginOf>;
type Setting = Awaited<ReturnType<typeof claudeLoginSetting>>;

interface RefreshDeps {
  readonly loginOff: string | undefined;
  readonly log: ((line: string) => void) | undefined;
  busy(): boolean;
  serial<T>(work: () => Promise<T>): Promise<T>;
  readSetting(): Promise<Setting>;
  resolveLogin(setting: Setting): Login;
  held(): Login;
  replace(login: Login): void;
  keysChanged(): Promise<void>;
  offersCurrent(): boolean;
  needsNow(): Promise<void>;
  offersNow(): Promise<void>;
}

/** One server's pending look at its login and the reading of the offers that follows it. */
export function claudeLoginRefresh({
  loginOff, log, busy, serial, readSetting, resolveLogin, held, replace, keysChanged, offersCurrent, needsNow, offersNow,
}: RefreshDeps) {
  // The latest hand-over of the login (a turn on or off, or a refresh), until env, needs and the offers are made from
  // it. It never fails: a failed reading is answered to the request that handed the login over, as a key's save is.
  let handing: Promise<void> = Promise.resolve();
  // Which the latest hand-over was (`why`: a refresh's or a turn on's or off's), whether its reading is still going
  // (`out`), and whether it failed (`failed`): the login held is then one env, needs and the offers were not made from,
  // and the next refresh hands it over again, though it finds it unchanged.
  let handed = { n: 0, why: "turn" as "refresh" | "turn", out: false, failed: false };
  /** The server's login replaced by `login`, then env, needs and the offers made again from it (keysChanged). */
  const handOver = (login: Login, why: "refresh" | "turn"): Promise<void> => {
    replace(login);
    const mine = { n: handed.n + 1, why, out: true, failed: false };
    handed = mine;
    const made = keysChanged();
    // Only the latest hand-over's end counts: an earlier one that ends after it says nothing of the login held.
    const ended = (failed: boolean) => void (handed === mine && (handed = { ...mine, out: false, failed }));
    handing = made.then(
      () => ended(false),
      () => ended(true),
    );
    return made;
  };
  // The refresh asked and not yet started: a request that asks for one meanwhile shares it, since its look at the
  // folders comes after that request asked. It answers the hand-over it waited for (handed.n).
  let asked: Promise<number> | undefined;
  // How many times a request looks at the login's folders (loginNow) before it gives up on a login that keeps changing.
  const LOGIN_ROUNDS = 3;
  /** One look at the login's folders (loginNow), and the wait for the latest hand-over's reading after it: answers which
   *  hand-over that was, once its reading has ended. */
  const refreshOnce = (): Promise<number> => {
    if (asked) return asked;
    if (busy()) log?.(logLine("claude_login_wait", { why: "queue" }));
    asked = serial(async () => {
      asked = undefined;
      const login = resolveLogin(await readSetting());
      if (!isDeepStrictEqual(login, held()) || handed.failed) return { made: handOver(login, "refresh"), n: handed.n };
      if (handed.out) log?.(logLine("claude_login_wait", { why: handed.why }));
      return { made: handing, n: handed.n };
    }).then(async ({ made, n }) => {
      await made;
      return n;
    });
    return asked;
  };
  /** The login runs here go on, as its folders are now (loginOf, one look at them), handed over where it differs from
   *  the one held. The held one is the start's or the last turn's, and a folder mended with a chmod since (or refused
   *  since) changes it with no turn: a run's check, a save's, a template's plan or apply (prepareApply) and capabilities
   *  ask this first, so they agree with the Settings view, which looks at the folders itself (loginAt). It answers once env,
   *  needs and the offers are made from the login it found, so no request sees a new login with the offers made before
   *  it. The look and the hand-over are one turn on the sign-ins' queue, the one way the setting changes, so a turn on or
   *  off asked meanwhile lands before the look or after the hand-over, never between them. The reading after the
   *  hand-over (keysChanged) goes on outside the queue, as a turn on's or off's does, so a sign-in, a turn on or off and
   *  the server's stop never wait on its probe of the offers; where a turn off lands during it, the turn off's own
   *  reading overtakes it (keysChanged's latest probe stands). Every refresh then waits for the latest hand-over's
   *  reading, its own or another's (a turn's, or another refresh's). A refresh that finds the login as held, where the
   *  latest reading failed, hands it over again, so a failed reading is made again by the next request, never left. The
   *  log says when a refresh waits: for its turn (why=queue), or for another's reading (why=refresh or why=turn).
   *  A reading that ends is not always one the offers were made by: a later hand-over (a turn on or off asked meanwhile)
   *  may have started a probe that dropped its own, or another's reading it waited for failed. So once its wait ends, a
   *  request goes on only where the hand-over it waited for is still the latest and did not fail; else it looks again
   *  (refreshOnce), which waits for the later one or hands a failed one over again. A reading its own hand-over started
   *  that fails is answered to it. A probe with no hand-over (a key's save, a harness key's, a new Ollama listing) can
   *  drop the hand-over's too, and then fail or still be out: the hand-over is still the latest and did not fail, yet the
   *  offers held were made before it. So the request also goes on only where the offers held are made from the inputs
   *  now (offersMadeFrom); where not, it makes them again as a key's save ends (offersNow: it waits for the probe out of
   *  these inputs, or probes itself, and a probe of its own that fails is answered to it), with no run relisted, as no
   *  key changed. It looks at most LOGIN_ROUNDS
   *  times, then is refused (unavailable, retryable), so turns that keep coming never hold it for ever. */
  const loginNow = async (): Promise<void> => {
    if (loginOff !== undefined) return;
    for (let round = 1; ; round++) {
      const n = await refreshOnce();
      const latest = () => handed.n === n && !handed.failed;
      // The inputs moved on with no key changed (a new Ollama listing, the login): what a revision that names no model
      // needs is made again from them first, as ollamaNow does, or the offers come back with a default it never read.
      if (latest() && !offersCurrent()) {
        await needsNow();
        await offersNow();
      }
      if (latest() && offersCurrent()) return;
      if (round >= LOGIN_ROUNDS) throw new ApiError("unavailable", `Claude Code's login on this machine was handed over again, or the offers made from it failed, each time this request waited for them, ${LOGIN_ROUNDS} times: ask again.`);
    }
  };
  return { handOver, loginNow };
}
