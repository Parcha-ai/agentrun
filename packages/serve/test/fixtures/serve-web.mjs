// web's functions on serve's parts, for a test that calls one alone: pi-browser's guard, the run's ledger as Pay, and a
// log line for what the model is not told.
import { searchBreaker } from "@parcha/agentrun-web";
import * as web from "@parcha/agentrun-web/server";
import { paidRequest } from "../../dist/paid-calls.js";
import { logLine } from "../../dist/print.js";
import { GUARD } from "../../dist/web-run.js";

/** A case's provider clients as webFetch's readers: `parallel`, a Parallel client; `firecrawl`, keyless Firecrawl's reader. */
const asReaders = ({ parallel, firecrawl, ...options }) => ({ ...options, readers: { ...(parallel ? { parallel: web.readerOf(web.parallelReads(parallel), searchBreaker()) } : {}), ...(firecrawl ? { "firecrawl-keyless": firecrawl } : {}) } });
export const webFetch = (url, { log, ...options } = {}) => web.webFetch(url, { ...asReaders(options), guard: GUARD, ...(log ? { log: (event, fields) => log(logLine(event, fields)) } : {}) });
export const parallelExtract = (apiKey, send = fetch) => web.parallelExtract(apiKey, send, paidRequest);
