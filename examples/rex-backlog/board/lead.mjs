// The main agent: one long run that the person talks to in a terminal, and that the board sends its news to.
import { BACK, HELLO } from "./agents.mjs";
import { isBusy, isDead } from "./agentrun.mjs";
import { lastWords } from "./transcript.mjs";

export class Lead {
  /** `mcpAuth` holds the keys to the board's tools. Only this run is given them. */
  constructor({ agentrun, mcpAuth, batch, now = Date.now }) {
    this.agentrun = agentrun;
    this.mcpAuth = mcpAuth;
    this.batch = batch;
    this.now = now;
    this.starts = 0;
    this.status = {};
  }

  /** The run to talk to, at work: a terminal cannot be opened on one that is over. The first call starts it. */
  async open() {
    const run = this.run && (await this.agentrun.run(this.run));
    if (run && !isDead(run)) {
      if (run.status === "completed") await this.agentrun.send(run, BACK, { mcpAuth: this.mcpAuth });
      return this.run;
    }
    const once = `${this.batch}-lead-${this.starts}`;
    this.run = await this.agentrun.start("backlog-lead", HELLO, {
      mcpAuth: this.mcpAuth,
      labels: { board: this.batch },
      once,
    });
    this.starts++;
    return this.run;
  }

  /** Tells it something. Returns false when there is nobody to tell. */
  async tell(text) {
    if (!this.run) return false;
    const run = await this.agentrun.run(this.run);
    if (isDead(run)) return false;
    await this.agentrun.send(run, `[board] ${text}`, { mcpAuth: this.mcpAuth });
    return true;
  }

  /** Reads its last words, for the views to show. */
  async refresh() {
    if (!this.run) return;
    const run = await this.agentrun.run(this.run);
    const words = lastWords(await this.agentrun.rows(this.run));
    const { status } = this;
    const said_at = words === status.words ? status.said_at : this.now();
    this.status = { busy: isBusy(run), words, said_at };
  }
}
