// fast-clock.mjs installed in a child process before its own code runs (`node --import` of this file), at the speed
// FAST_CLOCK_SPEED names (default 100): a CLI run in a test then plays minutes of a server's restart in a second.
import { fastClock } from "./fast-clock.mjs";

fastClock(Number(process.env.FAST_CLOCK_SPEED) || 100);
