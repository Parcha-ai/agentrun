// fast-clock.mjs installed in a child process before its own code runs (`node --import` of this file), at the speed
// FAST_CLOCK_SPEED names (default 100): a CLI run in a test then plays minutes of a server's restart in a second.
// FAST_CLOCK_SUSPEND_MS, when set, is fastClock's suspendMs, and FAST_CLOCK_SUSPEND_AT its suspendAt.
import { fastClock } from "./fast-clock.mjs";

fastClock(Number(process.env.FAST_CLOCK_SPEED) || 100, { suspendMs: Number(process.env.FAST_CLOCK_SUSPEND_MS) || 0, suspendAt: Number(process.env.FAST_CLOCK_SUSPEND_AT) || undefined });
