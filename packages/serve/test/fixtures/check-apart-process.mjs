// What a test puts in the place of a big file's check process (workspace/checks-apart.ts): it does as the file it is
// handed says, or answers what it was started with.
process.on("message", (job) => {
  const ask = JSON.parse(String(job.data).slice(0, String(job.data).indexOf("\n")));
  const answer = (reply) => process.send(reply);
  if (ask.do === "hang") return;
  if (ask.do === "die") process.exit(0);
  if (ask.do === "started") return answer({ id: job.id, data: JSON.stringify({ argv: process.argv, execArgv: process.execArgv, env: process.env, keys: Object.keys(job) }) });
  if (ask.do === "reply") return answer(ask.reply);
  setTimeout(() => answer({ id: job.id, same: true }), ask.ms ?? 0);
});
