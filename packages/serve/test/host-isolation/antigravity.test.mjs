// antigravity at its pinned release, over ACP. Its agent runs shell and file tools of its own on the server's host, and its model is
// its vendor's own service, so no loopback model drives a run of it. Its suite is a refusal suite (refusal.mjs): on a
// server that serves others (API-only, a public URL) its agent process never starts, and the save, the run's start and
// each claim are refused in the refusal's words; on a loopback server of one's own it runs (the control). What it may
// start and see is declared beside its pin (run-adapters-acp/src/host-isolation.json).
import { refusalSuite } from "./refusal.mjs";

refusalSuite({ harness: "antigravity" });
