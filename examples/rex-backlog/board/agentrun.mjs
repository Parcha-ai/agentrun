// The parts of AgentRun's API the board uses. See https://github.com/Parcha-ai/agentrun for all of it.
import { setTimeout as sleep } from "node:timers/promises";

const TIMEOUT_MS = 20_000;

/** The run's turn is over. A run held open by a terminal still reads "working", and idle. */
export const isOver = (run) =>
  run.status === "completed" || (run.status === "working" && run.state === "idle");

/** The run can take no more messages. */
export const isDead = (run) => run.status === "failed" || run.status === "cancelled";

/** The run is at work now, or about to be. */
export const isBusy = (run) =>
  run.status === "queued" || (run.status === "working" && run.state !== "idle");

/** The question the run waits on, or undefined. */
export const questionOf = (run) => (run.pending?.kind === "question" ? run.pending : undefined);

export class AgentRun {
  /** `url` is a server's address, with or without the `/v2` of its API. */
  constructor({ url, token }) {
    this.url = `${url.replace(/(\/v2)?\/*$/, "")}/v2`;
    this.token = token;
  }

  async request(method, path, body, headers = {}) {
    const response = await fetch(this.url + path, {
      method,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        ...headers,
      },
    });
    if (response.ok) return response;

    const said = await response.text();
    const error = new Error(`AgentRun ${method} ${path}: ${response.status} ${said.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }

  async json(...request) {
    return (await this.request(...request)).json();
  }

  /** Creates an agent, or updates the one an earlier start made. */
  async define(definition) {
    try {
      await this.request("POST", "/agents", { definition });
    } catch (error) {
      if (error.status !== 409) throw error;
      await this.request("PUT", `/agents/${definition.id}/definition`, { definition });
    }
  }

  /** Adds an MCP server that each run signs in to with its own key. `headers` only lists the tools, now. */
  connect(name, url, headers) {
    const auth = { type: "per_run", headers };
    return this.request("PUT", `/settings/mcp-servers/${name}`, { url, auth });
  }

  /** Starts a run and returns its ID. The same `once` never starts a second one. */
  async start(agent, content, { mcpAuth, labels, once }) {
    const run = await this.json(
      "POST",
      `/agents/${agent}/runs`,
      { input: { content }, mcp_auth: mcpAuth, labels },
      { "idempotency-key": once },
    );
    return run.run_id;
  }

  run(id) {
    return this.json("GET", `/runs/${id}`);
  }

  /** Every run that carries a label, by ID. */
  async runs(label) {
    const found = new Map();
    const query = new URLSearchParams({ limit: "100", label });
    for (;;) {
      const page = await this.json("GET", `/runs?${query}`);
      for (const run of page.runs) found.set(run.run_id, run);
      if (!page.next_cursor) return found;
      query.set("cursor", page.next_cursor);
    }
  }

  /**
   * Sends a message to a run as it was when it was read. It is taken as an answer only to the question
   * asked at `answers`; AgentRun refuses it with 412 when the run has moved on.
   */
  async send(run, content, { mcpAuth, answers } = {}) {
    const message = { content };
    if (answers) message.question_asked_at = answers;
    else if (run.status === "completed") message.expect_mode = "follow_up";
    else if (isBusy(run)) message.expect_mode = "steer";
    // A run that is over has lost its keys, so it is given them again.
    if (isOver(run)) message.mcp_auth = mcpAuth;
    await this.request("POST", `/runs/${run.run_id}/messages`, message);
  }

  /** Stops a run where it is, and waits until it has. A message carries on from there. */
  async stop(id) {
    await this.request("POST", `/runs/${id}/stop`);
    for (let tries = 0; tries < 40; tries++) {
      if (!isBusy(await this.run(id))) return;
      await sleep(250);
    }
    throw new Error("its run is still stopping");
  }

  async cancel(id) {
    await this.request("POST", `/runs/${id}/cancel`);
  }

  /** Everything a run has said and done. */
  async rows(id) {
    const rows = [];
    for (let after = 0; ; ) {
      const page = await this.json("GET", `/runs/${id}/timeline?after=${after}`);
      rows.push(...page.rows);
      if (!page.has_more) return rows;
      after = page.next_after;
    }
  }

  /** A file from a run, or undefined when it has none of that name. */
  async file(id, path) {
    try {
      const parts = path.split("/").map(encodeURIComponent);
      const response = await this.request("GET", `/runs/${id}/files/${parts.join("/")}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error.status === 404) return undefined;
      throw error;
    }
  }
}
