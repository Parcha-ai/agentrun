// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-claude-code/src/transcript.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import type { CapCut } from '@parcha/agentrun-kernel';
import type { TranscriptEntry } from './host/process.js';

/**
 * The normalized transcript (harness-world-process's `transcript` stream) and
 * the live events, from the Agent SDK's messages.
 *
 * `query()` yields one `assistant` message per completed content block
 * (thinking, text, tool_use), `stream_event` deltas while a block streams
 * (with `includePartialMessages`), and one `result` per turn. This keeps the
 * text said since the last tool call, writes it with the call that follows it
 * (`{ role: 'assistant', text, toolCalls }`), and writes the rest and a `turn`
 * entry at the result. Text deltas go to the live stream, and the text of a
 * message that came whole (no deltas: the CLI's non-streaming retry of a
 * stalled request) goes there from its blocks. Subagent messages
 * (`parent_tool_use_id` set) are left out.
 *
 * Pure: the drive hands it SDK messages and gets entries back through `sink`,
 * so it is tested on recorded messages.
 */

export interface TranscriptSink {
  /** `of`: the id of the model's message that an assistant entry's text begins in, when it has one. */
  message(entry: TranscriptEntry, of?: string): void;
  live(event: unknown): void;
}

/** The MCP server name the workspace tools are served under: the model sees `mcp__hands__<tool>`. */
export const MCP_SERVER = 'hands';
const MCP_PREFIX = `mcp__${MCP_SERVER}__`;

/** A tool's name without the MCP prefix. */
export const bareToolName = (name: string) => (name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name);

/** The most messages a turn's `result` names as consumed. */
export const RESULT_NAMES_MOST = 64;

/** How a turn ended, from its `result` message. */
export interface TurnEnd {
  status: 'completed' | 'failed';
  error?: string;
  /** More turns follow without new input (`queued_turn_count`). */
  queued: number;
  /**
   * The `uuid`s of the user messages this turn consumed (`user_message_uuids`; all it took where that list is full), or
   * `undefined` from a CLI that does not report them.
   */
  consumed?: string[];
  /** A turn the CLI started itself, for a sub-agent's end or cut, that took none of what was sent. */
  unasked?: true;
  sessionId?: string;
  /** The turn's final answer was cut at the model's output limit (`stop_reason` max_tokens on its result): the CLI's
   *  own recovery of it was spent. With the turn's output tokens, as its result reports them. */
  stopReason?: 'length';
  outputTokens?: number;
  /** The cut answer went with the output the run's cap limited it to (ModelTicket.capCut): the cap, and the least cap
   *  that sends it whole. Set by the harness at the turn's end, never by the CLI's result. */
  capCut?: CapCut;
}

type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown };
type ResultBlock = { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown };

/** The CLI's own refusal of a call, before any hook or tool server sees it (a tool the session doesn't have, say). */
const CLI_REFUSAL = /<tool_use_error>([\s\S]*?)<\/tool_use_error>/;

/** The CLI's envelope for a failed API request: `API Error: <status>`, alone or after its sign-in words. */
const API_STATUS = /\bAPI Error: \d{3}\b/;

/**
 * A failed turn's words with the HTTP status its last API request failed with (the result's `api_error_status`, 400 to
 * 599), in the CLI's own envelope at their start: `API Error: 404 There's an issue with the selected model (…)`. The CLI
 * words some failures with no status at all (a 404 for the model is "There's an issue with the selected model"), so a
 * reader of the turn's error (serve's providerStatus) could not tell the model's provider failed it. Words that already
 * carry the envelope, and a turn with no such status, are kept as they are.
 */
export function withApiStatus(said: string, status: unknown): string {
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599 || API_STATUS.test(said)) return said;
  return `API Error: ${status} ${said}`;
}
/** The model name the CLI gives an answer it made itself, with no request (its own error said as an answer). */
export const SYNTHETIC_MODEL = '<synthetic>';

/** Whether `held`, the text of an answer the CLI made itself, is the echo of the turn's error result `result`: its exact
 *  words, never a near match or text that merely holds them. */
export function echoes(held: string, result: unknown): boolean {
  return typeof result === 'string' && result !== '' && held === result;
}

/** What the run reads after a text that broke off, once the next try shows itself. */
const BROKE_OFF = 'The answer above broke off before its end. The model was asked again.';

// The SDK's message union, structurally (the SDK is a peer dependency).
type SdkMessage = { type: string; subtype?: string; parent_tool_use_id?: string | null; [k: string]: unknown };

export class TranscriptBuilder {
  private said = '';
  /** The id of the message `said` begins in. */
  private saidIn: string | undefined;
  private readonly written = new Set<string>();
  private readonly waiters = new Map<string, (() => void)[]>();
  /** Each call the model made, by its id: its name as the model gave it and its input. */
  private readonly asked = new Map<string, { name: string; input: unknown }>();
  /** Calls that reached the session's tool server (`beforeCall`): their error, whatever its text, is theirs, not a refusal. */
  private readonly bridged = new Set<string>();
  /** The model's last message was cut at its output limit, and the turn has not ended: the CLI resumes it itself, so the
   *  next text the model says is a message of its own (`text_end` before it). */
  private cutPending = false;
  /** The streamed message (its `message_start` id), and the ids of the messages whose text streamed: a message the CLI
   *  got whole (its non-streaming retry of a stalled stream) has no deltas, and its text is said live from its blocks. */
  private streaming: string | undefined;
  private readonly streamed = new Set<string>();
  /** Text deltas no `assistant` text block has claimed yet: how a message with no id reads as streamed. */
  private unclaimed = false;
  /** Text was said live since the last message boundary: a whole answer after it is a message of its own. */
  private saying = false;
  /** The message whose whole text was said last (`id` its id, if it has one): its next text block is more of that
   *  message, as a streamed message's blocks are, never a message of its own. With no id, the next whole block before any
   *  delta, call or cut is taken as more of it: a model's next message in one turn follows a call or a cut. */
  private whole: { id: string | undefined } | undefined;
  /** What the stream said live since its message's text was last claimed or cut: a whole retry that begins with it (the
   *  CLI asking again after the stream stalled) says only the rest, so the stalled part is not said twice. */
  private partial = '';
  /** The text blocks of answers the CLI made itself (`model` SYNTHETIC_MODEL), not yet said: held until the next message,
   *  so a turn's error result can drop the one that only echoes it, at the result, before it reaches the live stream, whose
   *  text the host journals as what the model said. Anything else that arrives first says them as before. */
  private held: { id: string | undefined; text: string; error?: unknown }[] = [];

  /** The messages the CLI said it took since the last turn's end (`command_lifecycle`). It says so of each one, before the
   *  result of the turn that took it. */
  private readonly took = new Set<string>();

  constructor(private readonly sink: TranscriptSink) {}

  /** One message from `query()`. Returns how the turn ended for a `result`. */
  observe(m: SdkMessage): TurnEnd | undefined {
    if (m.parent_tool_use_id) return undefined;
    if (m.type === 'command_lifecycle') {
      if (m.state === 'started' && typeof m.command_uuid === 'string') this.took.add(m.command_uuid);
      return undefined;
    }
    if (m.type !== 'result' && !(m.type === 'assistant' && (m.message as { model?: unknown } | undefined)?.model === SYNTHETIC_MODEL)) this.sayHeld();
    if (m.type === 'stream_event') {
      const ev = m.event as { type?: string; message?: { id?: unknown }; delta?: { type?: string; text?: string; stop_reason?: string | null } } | undefined;
      if (ev?.type === 'message_start') {
        // Text no whole message claimed, and a new message: the answer broke off and this is the next try, a message of
        // its own.
        if (this.partial !== '' && !this.cutPending) {
          this.sink.live({ type: 'text_end' });
          this.saying = false;
          this.sayBrokeOff();
          this.partial = '';
          this.unclaimed = false;
        }
        this.streaming = typeof ev.message?.id === 'string' ? ev.message.id : undefined;
      }
      // A message the model's output limit cut: the CLI resumes it in the same turn ("Output token limit hit"), and the
      // message that follows is the model's next one, not more of this one.
      if (ev?.type === 'message_delta' && ev.delta?.stop_reason === 'max_tokens') this.cutPending = true;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
        if (this.cutPending) {
          this.sink.live({ type: 'text_end' });
          this.partial = '';
        }
        this.cutPending = false;
        if (this.streaming !== undefined) this.streamed.add(this.streaming);
        this.partial += ev.delta.text;
        this.unclaimed = true;
        this.saying = true;
        this.whole = undefined;
        this.sink.live({ type: 'text', delta: ev.delta.text });
      }
      return undefined;
    }
    if (m.type === 'assistant') {
      const message = m.message as { id?: unknown; content?: unknown } | undefined;
      const content = message?.content;
      for (const block of Array.isArray(content) ? (content as Block[]) : []) {
        if (block.type === 'text' && block.text && (message as { model?: unknown } | undefined)?.model === SYNTHETIC_MODEL) this.held.push({ id: typeof message?.id === 'string' ? message.id : undefined, text: block.text, error: m.error });
        else if (block.type === 'text' && block.text) this.say(typeof message?.id === 'string' ? message.id : undefined, block.text); else if (block.type === 'tool_use' && block.id) {
          this.asked.set(block.id, { name: bareToolName(block.name ?? 'tool'), input: block.input });
          this.call(block.id, bareToolName(block.name ?? 'tool'));
        }
      }
      return undefined;
    }
    if (m.type === 'user') {
      // A call the CLI refused itself is answered at once with its error: the call never ran, and the host is told.
      const content = (m.message as { content?: unknown } | undefined)?.content;
      for (const block of Array.isArray(content) ? (content as ResultBlock[]) : []) {
        if (block.type !== 'tool_result' || block.is_error !== true || !block.tool_use_id || this.bridged.has(block.tool_use_id)) continue;
        const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? (block.content as { text?: string }[]).map((c) => c?.text ?? '').join('') : '';
        const refused = CLI_REFUSAL.exec(text);
        if (!refused) continue;
        const asked = this.asked.get(block.tool_use_id);
        this.sink.live({ type: 'tool_refused', callId: block.tool_use_id, name: asked?.name ?? 'tool', args: asked?.input ?? {}, reason: refused[1]!.replace(/^Error:\s*/, '').trim().slice(0, 300) });
      }
      return undefined;
    }
    if (m.type === 'result') {
      const isError = m.is_error === true || m.subtype !== 'success';
      const errors = Array.isArray(m.errors) ? (m.errors as unknown[]).map(String) : [];
      const said = isError ? (typeof m.result === 'string' && m.result) || errors.join('; ') || String(m.subtype) : undefined;
      const error = said === undefined ? undefined : withApiStatus(said, m.api_error_status);
      // A turn the CLI ended on its own error says that error as an answer it made itself first (SYNTHETIC_MODEL), the same
      // words as its result (an input over the window it allows the model: "Prompt is too long", before any request is
      // sent). Those words are the CLI's, not the model's: they are the turn's error (its `turn` entry, and the run's error
      // row), never a message the model said, live or in the transcript, which would read as the model at work with no
      // request booked. Only that exact echo, held until now, goes; everything else the turn said stays.
      if (isError) this.dropEcho(m.result);
      this.sayHeld();
      const named = Array.isArray(m.user_message_uuids)
        ? (m.user_message_uuids as unknown[]).map(String)
        : typeof m.user_message_uuid === 'string'
          ? [m.user_message_uuid]
          : undefined;
      // A full list may leave out some that the turn took.
      const consumed = named && named.length >= RESULT_NAMES_MOST ? [...new Set([...named, ...this.took])] : named;
      this.took.clear();
      this.cutPending = false;
      this.saying = false;
      this.unclaimed = false;
      this.whole = undefined;
      this.partial = '';
      // The turn's final answer still cut: the CLI's recovery of it was spent.
      const output = (m.usage as { output_tokens?: unknown } | undefined)?.output_tokens;
      const cut = !isError && m.stop_reason === 'max_tokens' ? { stopReason: 'length' as const, ...(typeof output === 'number' ? { outputTokens: output } : {}) } : {};
      return {
        status: isError ? 'failed' : 'completed',
        ...(error ? { error } : {}),
        ...cut,
        queued: typeof m.queued_turn_count === 'number' ? m.queued_turn_count : 0,
        ...(consumed ? { consumed } : (m.origin as { kind?: unknown } | undefined)?.kind === 'task-notification' ? { unasked: true as const } : {}),
        ...(typeof m.session_id === 'string' ? { sessionId: m.session_id } : {}),
      };
    }
    return undefined;
  }

  /**
   * Write the turn's last text and its end. Called at each `result`, or with
   * `interrupted` when the drive stops a turn it cannot finish. `waiting`: the
   * submissions the CLI has and this turn did not take.
   */
  endTurn(end: Pick<TurnEnd, 'status' | 'error' | 'stopReason' | 'outputTokens' | 'capCut'> | { status: 'interrupted'; error?: string }, waiting: string[] = []): void {
    if (end.status === 'interrupted') this.cut(true);
    else this.sayHeld();
    if (this.said) this.sink.message({ type: 'message', role: 'assistant', text: this.said }, this.saidIn);
    this.said = '';
    const cut = 'stopReason' in end && end.stopReason ? { stopReason: end.stopReason, ...(end.outputTokens !== undefined ? { outputTokens: end.outputTokens } : {}), ...(end.capCut ? { capCut: end.capCut } : {}) } : {};
    this.sink.message({ type: 'turn', status: end.status, ...(end.error ? { error: end.error } : {}), ...cut, ...(waiting.length ? { waiting } : {}) });
  }

  /**
   * A tool call is about to run (its MCP handler was called). The message
   * that made it is written first: by `observe`, which normally sees the
   * `tool_use` block a moment before the handler runs (the CLI writes the
   * block before it calls the tool); after `waitMs`, by this.
   */
  async beforeCall(id: string, name: string, waitMs = 1000): Promise<void> {
    this.bridged.add(id);
    if (this.written.has(id)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, waitMs);
      this.waiters.set(id, [...(this.waiters.get(id) ?? []), done]);
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
    this.call(id, name);
  }

  /** A text block of an `assistant` message (`id` its id): in the turn's text, and said live unless it streamed. */
  private say(id: string | undefined, text: string, synthetic = false): void {
    if (!this.said) this.saidIn = id;
    this.said = this.said ? `${this.said}\n\n${text}` : text;
    this.sayUnstreamed(id, text, synthetic);
  }

  /** Drop the held answer that only echoes `result`, a turn's error. */
  private dropEcho(result: unknown): void {
    const last = this.held.at(-1);
    if (last && echoes(last.text, result)) this.held.pop();
  }

  /** The CLI's turn ended on `result`, an error the turn goes on from with another CLI: the error is no message of the
   *  model's, and what the model said since its last call is written, so the resumed turn keeps it. */
  goOn(result: unknown): void {
    this.dropEcho(result);
    this.sayHeld();
    if (this.said) this.sink.message({ type: 'message', role: 'assistant', text: this.said }, this.saidIn);
    this.said = '';
  }

  /** A turn cut before its result (a stop, a close, the CLI exiting mid-turn): no result came to tell an error the CLI
   *  said from an answer, so what it made itself is never said or written as one. With `tell` it is told as a notice, in
   *  the CLI's words, marked `error` when the CLI says it reports one. */
  cut(tell: boolean): void {
    // A stopped answer did not break off: the next turn's first message says nothing of it.
    this.partial = '';
    this.unclaimed = false;
    const held = this.held;
    this.held = [];
    if (!tell) return;
    for (const { text, error } of held) this.sink.live({ type: 'notice', text, ...(error === undefined ? {} : { error: true }) });
  }

  /** The held answers the CLI made itself, said as any other answer, in order. */
  sayHeld(): void {
    const held = this.held;
    this.held = [];
    for (const one of held) this.say(one.id, one.text, true);
  }

  /**
   * A text block of an `assistant` message, said live when none of its text streamed: the CLI asks again without
   * streaming when a streamed request stalls, and that answer comes whole. A message with an id streamed when a delta
   * came under its `message_start`; one with none, when the deltas since the last text block say its text exactly (a
   * streamed block's text is its deltas; a whole retry's runs past them). A whole message's text
   * blocks are one message live, as a streamed one's are. A whole retry that begins with what its stalled stream already
   * said goes on from there, as the same message: only the rest is said. One with an id that does not begin with it is
   * the next try after an answer that broke off, unless the CLI made it itself (`synthetic`).
   */
  private sayUnstreamed(id: string | undefined, text: string, synthetic: boolean): void {
    const partial = this.partial;
    this.partial = '';
    const streamed = id === undefined ? this.unclaimed && text === partial : this.streamed.has(id);
    this.unclaimed = false;
    // A block whose text streamed is said already, and is still this message's: a whole block after it, with no delta
    // between, is more of it (a retry's first block that says exactly what its stalled stream did, then the rest).
    if (streamed) {
      this.whole = { id };
      return;
    }
    const more = this.whole !== undefined && this.whole.id === id;
    const goesOn = !more && !this.cutPending && partial !== '' && text.startsWith(partial);
    const brokeOff = !synthetic && id !== undefined && !more && !goesOn && !this.cutPending && partial !== '';
    if (!goesOn && (this.cutPending || (this.saying && !more))) this.sink.live({ type: 'text_end' });
    if (brokeOff) this.sayBrokeOff();
    this.cutPending = false;
    this.saying = true;
    this.whole = { id };
    const rest = goesOn ? text.slice(partial.length) : text;
    if (rest) this.sink.live({ type: 'text', delta: rest });
  }

  private sayBrokeOff(): void {
    this.sink.live({ type: 'notice', text: BROKE_OFF });
  }

  private call(id: string, name: string): void {
    if (this.written.has(id)) return;
    this.written.add(id);
    this.saying = false;
    this.whole = undefined;
    this.partial = '';
    this.sink.message({ type: 'message', role: 'assistant', text: this.said, toolCalls: [{ id, name }] }, this.saidIn);
    this.said = '';
    for (const w of this.waiters.get(id) ?? []) w();
    this.waiters.delete(id);
  }
}
