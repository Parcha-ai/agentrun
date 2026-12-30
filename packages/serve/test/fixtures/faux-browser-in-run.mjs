// Preloaded into a run's own process (NODE_OPTIONS on its runner) to give it the fake browser (faux-browser.mjs) while
// its model is a stand-in API that needs a key. The fake browser is read only beside the fake model's switch, which on
// the runner itself would withhold every model key; set here, the run's process has been handed its key already.
process.env.AGENTRUN_SERVE_FAUX = new URL("./faux-browse-ask-browse.mjs", import.meta.url).pathname;
process.env.AGENTRUN_SERVE_FAUX_BROWSER = new URL("./faux-browser.mjs", import.meta.url).pathname;
