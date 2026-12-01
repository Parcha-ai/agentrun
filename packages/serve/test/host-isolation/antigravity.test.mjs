// antigravity at its pinned release, over ACP: registered so the registry holds every harness to a suite, and skipped, saying
// why. Its model is its vendor's own service, reached on the owner's key with the vendor's own protocol, so no loopback
// model can drive a run of it, and a run with no model never reaches a claim's tools, hooks or follow-ups. What it may
// start and see is still declared beside its pin (run-adapters-acp/src/host-isolation.json).
import { hostIsolationSuite } from "./engine.mjs";

hostIsolationSuite({
  harness: "antigravity",
  skip: "its model is its vendor's own service: no loopback model can drive a run of it",
  definition: { harness: "antigravity" },
  env: () => ({}),
  control: async () => {},
});
