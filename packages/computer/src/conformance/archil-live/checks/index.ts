// Every live check, in the order a run takes them: the cheap ones that need one or two sandboxes first, and first among
// those the ones whose failure would make the rest moot.
import type { LiveCheck } from "../check.js";
import { agentrunInsideCheck } from "./agentrun-inside.js";
import { appPortCheck } from "./app-port.js";
import { controlCheck } from "./control.js";
import { factsCheck } from "./facts.js";
import { noWayOutCheck } from "./no-way-out.js";
import { nothingEarlyCheck } from "./nothing-early.js";
import { pauseWakeCheck } from "./pause-wake.js";
import { sizeCheck } from "./size.js";
import { startCheck } from "./start.js";
import { togetherCheck } from "./together.js";

export const liveChecks: readonly LiveCheck[] = [sizeCheck, noWayOutCheck, controlCheck, nothingEarlyCheck, factsCheck, appPortCheck, pauseWakeCheck, startCheck, togetherCheck, agentrunInsideCheck];
