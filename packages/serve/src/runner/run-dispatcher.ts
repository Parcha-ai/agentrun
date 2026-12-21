// A run's own process (run-child.ts imports it right after its OOM score, before anything calls out): this package's
// undici as the process's global dispatcher, routed as Node would route its fetch (env-proxy.ts installRunDispatcher). A
// model's stream, a page or a webhook's answer the run reads with no dispatcher of its own is read through it.
import { installRunDispatcher } from "../env-proxy.js";

installRunDispatcher();
