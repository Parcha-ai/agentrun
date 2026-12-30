// The ACP harnesses' facts alone (Goose's, Cursor's, agy's, Muse's and Grok Build's AdapterFacts), for a harness table
// that lists them at load: without the adapters, their client and their recipes, which a process loads only when it
// makes an ACP run. Written for AgentRun.
export { gooseFacts } from "./goose-facts.js";
export { cursorFacts } from "./cursor-facts.js";
export { agyFacts } from "./agy-facts.js";
export { museFacts } from "./muse-facts.js";
export { grokFacts } from "./grok-facts.js";
// The one check these facts share, for a harness of another package whose facts read it too (serve's opencode).
export { saysNotAnswering } from "./host/failing-step.js";
