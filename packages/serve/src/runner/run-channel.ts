// The channel between a runner and a run's own process (run-child.ts): one inherited Unix socket, frames of a 4-byte
// length and a V8-serialized message, at most MAX_FRAME bytes each. Either side calls the other: a call names a target
// (a name the other side exposed, or a handle it was given) and a method, and is answered with a value or an error.
//
// What crosses is data, with three exceptions, each passed by reference as a handle the receiver calls back through:
// a function, an object with methods (a computer, a Workspace), and an AbortSignal (its abort is posted across). An
// object with methods that is its own async iterator (next() and Symbol.asyncIterator: an async generator, a download's
// read) stays one across, so `for await` reads it there as here, a call per step. The
// sender keeps what it handed until the receiver's stand-in of it is collected (a release is then posted) or the
// channel ends, so a long run's callbacks do not pile up on either side. An
// error crosses as its name, message, code and own fields, made again on the other side as an instance of the class of
// that name when ERRORS lists it, so `instanceof Fenced` holds across the channel.
//
// The runner's side treats every frame as untrusted: the run's process runs code nodes and extensions. A frame over the
// cap, one that does not deserialize, or one that is not a message is the end of the channel (onClose), and the runner
// fails the run. A call to a target nobody exposed, or to a method a handle's object does not have, is refused. What a
// target lets a call do is the target's own business (run-child-host.ts binds each to the claim).
import { AsyncLocalStorage } from "node:async_hooks";
import { deserialize, serialize } from "node:v8";
import type { Duplex } from "node:stream";

/** The most a frame may hold, in bytes: a journal commit of a long turn fits many times over. */
export const MAX_FRAME = 32 * 1024 * 1024;

/** The channel ended: its socket closed, or a frame broke the protocol. Every call in flight fails with it. */
export class ChannelClosed extends Error {
  override name = "ChannelClosed";
}

/** The channel ended because a frame broke its protocol (past the cap, unreadable, not a message): the other side wrote
 *  what no channel sends, never a socket that closed under it. */
export class ChannelBroken extends ChannelClosed {
  override name = "ChannelBroken";
}

/** A call the other side refused before running it: no such target or method. */
export class ChannelRefused extends Error {
  override name = "ChannelRefused";
}

/** A call or an answer past the channel's cap: it fails alone, and the channel goes on. It crosses as itself (registered
 *  on both sides), so a runner can tell a run with a record that cannot cross from one that may go on; its message names
 *  the bytes and the cap. A paged read is kept within the cap page by page (run-child-host.ts pagedWithin), and a read's
 *  answer past what a page may hold crosses in pieces its receiver pulls (big-reads.ts). */
export class FrameTooLarge extends RangeError {
  override name = "FrameTooLarge";
  /** The bytes of the call or answer the channel did not send, and its cap, when the channel measured them (#send). */
  declare bytes?: number;
  declare frame?: number;
}

/** A turn of the run whose journal commit is past the channel's frame (several full-size images in one turn): the run's
 *  process fails it in these words (big-reads.ts commitWithin), and the run ends with them (runner.ts TURN_TOO_LARGE). */
export class TurnTooLarge extends RangeError {
  override name = "TurnTooLarge";
}

/** An error class made again on the receiving side. `unprinted`: those of its own fields no print of it may show. */
type CrossingError = (abstract new (...args: never[]) => Error) & { readonly unprinted?: readonly string[] };

/** The error classes made again by name on the receiving side, so instanceof holds across the channel. Each side
 *  registers the ones it may receive (registerErrors). */
const ERRORS = new Map<string, CrossingError>();
export function registerErrors(classes: Record<string, CrossingError>): void {
  for (const [name, type] of Object.entries(classes)) ERRORS.set(name, type);
}

/** What a target exposed by name does with a call: its method and arguments, as decoded. */
export type Dispatch = (method: string, args: unknown[]) => unknown;

const TAG = "\u0000agentrun-rpc";
/** A post that aborts the stand-in of the sender's signal. */
const ABORT = "\u0000abort";
/** A post that tells the sender its handle's stand-in was let go of: it lets go of what it handed under it. */
const RELEASE = "\u0000release";
/** The reason an abort whose own reason cannot cross carries instead. */
export const ABORT_UNCARRIED = "the abort's reason cannot cross to the other process";
type Tagged =
  | { [TAG]: "fn"; h: number }
  | { [TAG]: "obj"; h: number; data: Record<string, unknown>; methods: string[]; ai?: true }
  | { [TAG]: "signal"; h: number; aborted: boolean; reason?: unknown }
  | { [TAG]: "error"; name: string; message: string; stack?: string; fields: Record<string, unknown> };

type Message =
  | { t: "call"; id: number; to: string | number; m: string; a: unknown[]; c?: unknown; r?: number }
  | { t: "ok"; id: number; v: unknown }
  | { t: "err"; id: number; e: unknown }
  | { t: "post"; to: string | number; m: string; a: unknown[] };

/** What `error` says, for words: its message, or itself as a string; never a throw (a getter or a toString may throw). */
function wordsOf(error: unknown): string {
  try {
    return isError(error) ? textOf(error.message) : textOf(error);
  } catch {
    return "it cannot be read";
  }
}

/** What a value says as an error's words: a string itself; a number, boolean or bigint as written; anything else NOT_TEXT.
 *  Never a call of user code: String() of a function is its source, and an object's toString is its own code, so neither
 *  is read (nor is a symbol's description), and none of them crosses to the other process in an error. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return NOT_TEXT;
}

/** The words of an error whose message is no text (textOf). */
const NOT_TEXT = "(not text)";

/** An error's keys that cross as its own text, never as fields (#decode sets a field over them). */
const UNFIELDED: ReadonlySet<string> = new Set(["cause", "name", "message", "stack"]);

/** An error's `code`, read for its stack's first line alone; undefined when reading it throws. */
function codeOf(error: Error): unknown {
  try {
    return (error as { code?: unknown }).code;
  } catch {
    return undefined;
  }
}

/** `stack`, when its first line is the one `name` and `words` make (V8's `<name>: <message>`, or Node's
 *  `<name> [<code>]: <message>`); else undefined. V8 writes that line from its own reads of the name and message when the
 *  stack is first read: a getter may give it other words than it gave here, and a stack read before its message changed
 *  keeps the old line, and either may be a function's source. */
function stackUnder(stack: unknown, name: string, words: string, code: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const heads = [name === "" ? words : words === "" ? name : `${name}: ${words}`];
  if (typeof code === "string" && code) heads.push(`${name} [${code}]${words === "" ? "" : `: ${words}`}`);
  return heads.some((head) => head !== "" && (stack === head || stack.startsWith(`${head}\n`))) ? stack : undefined;
}

/** Whether `value` is an Error; never a throw (a revoked Proxy, or one whose getPrototypeOf trap throws, is none). */
function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

const isPlain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** The names of `value`'s methods: its own and its prototypes', up to Object's, never the constructor. */
function methodsOf(value: object): string[] {
  const names = new Set<string>();
  for (let at: object | null = value; at && at !== Object.prototype && at !== Function.prototype; at = Object.getPrototypeOf(at)) {
    for (const name of Object.getOwnPropertyNames(at)) {
      if (name === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(at, name);
      if (descriptor && typeof descriptor.value === "function") names.add(name);
    }
  }
  return [...names];
}

/** Sets `key` as `target`'s own property, even "__proto__": a decoded key never reaches a setter or a prototype. */
const own = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
};

/** Whether `value`, with methods `methods` (methodsOf), is its own async iterator (an async generator): it has next(), and
 *  a Symbol.asyncIterator, each a method, read as methodsOf reads them (no getter runs). An iterable that is not its own
 *  iterator (a ReadableStream, an object with Symbol.asyncIterator alone) is not one: what would cross is the iterator
 *  its Symbol.asyncIterator makes, another object, made by running its code as it is encoded. */
function isAsyncIterator(value: object, methods: readonly string[]): boolean {
  if (!methods.includes("next")) return false;
  for (let at: object | null = value; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    const descriptor = Object.getOwnPropertyDescriptor(at, Symbol.asyncIterator);
    if (descriptor) return typeof descriptor.value === "function";
  }
  return false;
}

/** Whether `value` holds a function anywhere (itself, or a member): it then crosses as a handle. */
const hasMethods = (value: object): boolean => methodsOf(value).length > 0;

/** What a call names in its errors: its method, else its target's name, else a function handed across (no name at all). */
const calledName = (message: { to: string | number; m: string }): string =>
  message.m || (typeof message.to === "string" ? message.to : "a handed function");

export interface ChannelOptions {
  /** The most a frame may hold (MAX_FRAME). */
  readonly maxFrame?: number;
  /** Called once when the channel ends, with why. */
  readonly onClose?: (why: Error) => void;
  /** What each call this side makes carries beside its arguments, encoded as they are (a run's process: the ledger of
   *  the tool call it is made in, paid-calls.ts). None: nothing. */
  readonly context?: () => unknown;
  /** Runs each call the other side makes inside what it carried (a runner: paid-calls.ts bookedIn on that ledger). */
  readonly within?: (carried: unknown, run: () => unknown) => unknown;
  /** Runs a call the other side makes while it serves one of this side's calls (the call names it: `r`) inside the async
   *  context this side made that call in, kept until its answer: a run's process, whose handed objects (a computer client
   *  given to a Workspace) the runner calls back while serving the call that handed them, so their calls are still the
   *  tool call's (its ledger carried, its computer calls recorded). Never a runner's: a call the run's process names
   *  must not pick the context a runner's own call runs in. */
  readonly reenters?: true;
}

/** One side of the channel over `socket`. */
export class Channel {
  readonly #socket: Duplex;
  readonly #maxFrame: number;
  readonly #onClose: ((why: Error) => void) | undefined;
  readonly #context: (() => unknown) | undefined;
  readonly #within: ((carried: unknown, run: () => unknown) => unknown) | undefined;
  readonly #reenters: boolean;
  /** The id of the other side's call this side is serving, in the work that serves it: a call made from that work names
   *  it (`r`), so the other side can run it in its own context of that call (reenters). */
  readonly #serving = new AsyncLocalStorage<number>();
  #next = 1;
  /** Each call in flight; with reenters, the async context it was made in (AsyncLocalStorage.snapshot). */
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void; context?: <R>(fn: () => R) => R }>();
  /** What this side handed the other by reference: functions and objects with methods, each kept until the other side
   *  lets go of its stand-in (RELEASE) or the channel ends. */
  readonly #handles = new Map<number, unknown>();
  /** This side's signals the other side holds a stand-in of: the listener that posts each one's abort, removed when the
   *  other side lets go of it. */
  readonly #handedSignals = new Map<number, { readonly signal: AbortSignal; readonly listener: () => void }>();
  /** The handles the message being encoded handed so far (#encoded): let go of if it never crosses. */
  #handing: number[] | undefined;
  /** The stand-ins of the other side's signals, by its handle: each aborted here when it aborts there. Held weakly, so a
   *  stand-in nobody here holds any more is let go of (and the other side told). */
  readonly #signals = new Map<number, WeakRef<AbortSignal>>();
  /** Each stand-in signal's controller, alive as long as the signal is. */
  readonly #controllers = new WeakMap<AbortSignal, AbortController>();
  /** Tells the other side, once a stand-in of its handle is collected here, that it may let go of what it handed. */
  readonly #released = new FinalizationRegistry<number>((h) => {
    this.#signals.delete(h);
    this.tryPost(h, RELEASE, []);
  });
  readonly #targets = new Map<string, Dispatch>();
  /** The next frame's four-byte head as it comes in, and how many of its bytes have come. */
  readonly #head = Buffer.alloc(4);
  #headHave = 0;
  /** The body of a frame whose head has come and passed maxFrame, made at its length once, and how much of it has come:
   *  each chunk's bytes are copied straight into it, so a frame costs one copy of its bytes and one buffer, however many
   *  chunks it comes in. Undefined between frames. */
  #body: Buffer | undefined;
  #bodyHave = 0;
  #closed: Error | undefined;

  constructor(socket: Duplex, options: ChannelOptions = {}) {
    this.#socket = socket;
    this.#maxFrame = options.maxFrame ?? MAX_FRAME;
    this.#onClose = options.onClose;
    this.#context = options.context;
    this.#within = options.within;
    this.#reenters = options.reenters === true;
    socket.on("data", (chunk: Buffer) => this.#read(chunk));
    socket.on("error", (error) => this.close(new ChannelClosed(`the channel's socket failed: ${error.message}`)));
    socket.on("close", () => this.close(new ChannelClosed("the channel's socket closed")));
  }

  get closed(): boolean {
    return this.#closed !== undefined;
  }

  /** The most a frame of this channel may hold, in bytes: what a target bounds its answers by (run-child-host.ts pageCapOf). */
  get maxFrame(): number {
    return this.#maxFrame;
  }

  /** How many functions, objects and signals this side has handed the other and still keeps for it. */
  get handed(): number {
    return this.#handles.size + this.#handedSignals.size;
  }

  /** How many calls this side made that wait for their answer. */
  get waiting(): number {
    return this.#pending.size;
  }

  /** Answers calls to `name` with `dispatch`. */
  expose(name: string, dispatch: Dispatch): void {
    this.#targets.set(name, dispatch);
  }

  /** Calls `method` of target `to` with `args`: its answer, or its error. */
  call(to: string | number, method: string, args: readonly unknown[]): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const carried = this.#context?.();
      const serving = this.#serving.getStore();
      // Encoded before the call is pending: args #encode cannot carry (a cycle, a promise inside them) fail this call
      // alone, as the executor's throw, and leave nothing pending.
      const { message, handed } = this.#encoded((): Message => ({ t: "call", id, to, m: method, a: args.map((arg) => this.#encode(arg)), ...(carried !== undefined ? { c: this.#encode(carried) } : {}), ...(serving !== undefined ? { r: serving } : {}) }));
      this.#pending.set(id, { resolve, reject, ...(this.#reenters ? { context: AsyncLocalStorage.snapshot() } : {}) });
      if (this.#send(message)) this.#letGo(handed);
    });
  }

  /** Sends `method` of target `to` with `args`, with no answer. In order with every call. Args that cannot cross (a cycle
   *  or a promise inside them, a value V8 cannot serialize, past the frame) are thrown to the caller, nothing sent: a
   *  sender that must know (a journal's stage) learns it. tryPost is for a sender with no caller to tell. */
  post(to: string | number, method: string, args: readonly unknown[]): void {
    if (this.#closed) return;
    const { message, handed } = this.#encoded((): Message => ({ t: "post", to, m: method, a: args.map((arg) => this.#encode(arg)) }));
    const why = this.#send(message);
    if (!why) return;
    this.#letGo(handed);
    throw why;
  }

  /** post, for a sender with no caller to tell (a timer's, a listener's): args that cannot cross are not sent and it
   *  answers false, never a throw that would reach the process. */
  tryPost(to: string | number, method: string, args: readonly unknown[]): boolean {
    try {
      this.post(to, method, args);
      return true;
    } catch {
      return false;
    }
  }

  /** A stand-in for target `name`: `stub.a.b(...args)` calls method "a.b" of it. `props`: values read without a call. */
  remote<T>(name: string, props: Record<string, unknown> = {}): T {
    const channel = this;
    const at = (path: string): unknown =>
      new Proxy(function () {}, {
        get(_target, key) {
          if (typeof key === "symbol") return undefined;
          const next = path ? `${path}.${key}` : key;
          if (Object.hasOwn(props, next)) return props[next];
          // A promise-like check (await stub) must not read a method named "then".
          if (key === "then") return undefined;
          return at(next);
        },
        apply(_target, _this, args: unknown[]) {
          return channel.call(name, path, args);
        },
      });
    return at("") as T;
  }

  /** Ends the channel: every call in flight fails with `why`, and the socket is destroyed. */
  close(why: Error = new ChannelClosed("the channel was closed")): void {
    if (this.#closed) return;
    this.#closed = why;
    this.#body = undefined;
    for (const { reject } of this.#pending.values()) reject(why);
    this.#pending.clear();
    for (const ref of this.#signals.values()) {
      const signal = ref.deref();
      if (signal) this.#controllers.get(signal)?.abort(why);
    }
    this.#signals.clear();
    this.#handles.clear();
    for (const { signal, listener } of this.#handedSignals.values()) signal.removeEventListener("abort", listener);
    this.#handedSignals.clear();
    this.#socket.destroy();
    this.#onClose?.(why);
  }

  /** Runs `encode`, keeping the handles it hands (functions, objects with methods, signals): what it encoded and those
   *  handles, which its sender lets go of (#letGo) if the message never crosses. An encode that throws lets go of them
   *  itself before the throw goes on: a value that cannot cross leaves nothing kept for the other side. */
  #encoded<T>(encode: () => T): { message: T; handed: readonly number[] } {
    const outer = this.#handing;
    const handed: number[] = [];
    this.#handing = handed;
    try {
      return { message: encode(), handed };
    } catch (error) {
      this.#letGo(handed);
      throw error;
    } finally {
      this.#handing = outer;
    }
  }

  /** Lets go of what this side handed under each of `handles`: the function or object kept, a signal's listener. */
  #letGo(handles: readonly number[]): void {
    for (const h of handles) {
      this.#handles.delete(h);
      const handed = this.#handedSignals.get(h);
      if (handed) handed.signal.removeEventListener("abort", handed.listener);
      this.#handedSignals.delete(h);
    }
  }

  /** Writes `message` as one frame: undefined once written, else why it could not cross (a value V8 cannot serialize, past
   *  the frame), which fails that message alone, never the channel. A call is rejected with it; an answer is said as an
   *  error instead, and an error as one in fixed words (`last`: those words, never said again, so a frame too small for
   *  even them ends there); a post's sender throws it. */
  #send(message: Message, last = false): Error | undefined {
    let body: Buffer;
    try {
      body = serialize(message);
    } catch (error) {
      const words = wordsOf(error);
      if (message.t === "call") return this.#refuse(message.id, new TypeError(`a value of ${calledName(message)} cannot cross to the other process: ${words}`));
      // Not its words, for an answer or an error: a clone's error may quote what failed, and an answer's crosses (as an error
      // instead). A call's and a post's stay with their sender.
      if (message.t === "ok") return this.#instead(message.id, new TypeError("an answer cannot cross to the other process: a value in it cannot be cloned"), false);
      if (message.t === "err") {
        const why = new TypeError("an error cannot cross to the other process: a value in it cannot be cloned");
        return last ? why : this.#instead(message.id, why, true);
      }
      return new TypeError(`a value of ${calledName(message)} cannot cross to the other process: ${words}`);
    }
    if (body.length > this.#maxFrame) {
      const sized = (error: Error): Error => Object.assign(error, { bytes: body.length, frame: this.#maxFrame });
      if (message.t === "call") return this.#refuse(message.id, sized(new FrameTooLarge(`a call of ${calledName(message)} is ${body.length} bytes, past the channel's ${this.#maxFrame}`)));
      if (message.t === "ok") return this.#instead(message.id, new FrameTooLarge(`an answer of ${body.length} bytes is past the channel's ${this.#maxFrame}`), false);
      if (message.t === "err") {
        const why = sized(new FrameTooLarge(`an error of ${body.length} bytes is past the channel's ${this.#maxFrame}`));
        return last ? why : this.#instead(message.id, why, true);
      }
      return sized(new FrameTooLarge(`a post of ${calledName(message)} is ${body.length} bytes, past the channel's ${this.#maxFrame}`));
    }
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.#socket.write(Buffer.concat([head, body]));
    return undefined;
  }

  /** Call `id`, which could not cross, fails with `why`: nothing of it stays pending. */
  #refuse(id: number, why: Error): Error {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    pending?.reject(why);
    return why;
  }

  /** The answer to call `id`, which could not cross, said as the error `why` instead (#encodeData: it hands nothing).
   *  `after`: the answer was itself an error, so `why` is in fixed words, sent `last`. */
  #instead(id: number, why: Error, after: boolean): Error {
    this.#send({ t: "err", id, e: this.#encodeData(why) }, after);
    return why;
  }

  #read(chunk: Buffer): void {
    let at = 0;
    while (!this.#closed && at < chunk.length) {
      if (!this.#body) {
        // The head, gathered across chunks when it is split.
        const headTake = Math.min(4 - this.#headHave, chunk.length - at);
        chunk.copy(this.#head, this.#headHave, at, at + headTake);
        this.#headHave += headTake;
        at += headTake;
        if (this.#headHave < 4) return;
        const length = this.#head.readUInt32BE(0);
        if (length > this.#maxFrame) return this.close(new ChannelBroken(`a frame of ${length} bytes is past the channel's ${this.#maxFrame}`));
        this.#headHave = 0;
        // A body the chunk holds whole is read where it is, with no copy.
        if (chunk.length - at >= length) {
          const body = chunk.subarray(at, at + length);
          at += length;
          this.#deliver(body);
          continue;
        }
        this.#body = Buffer.allocUnsafe(length);
        this.#bodyHave = 0;
      }
      const body = this.#body;
      const bodyTake = Math.min(body.length - this.#bodyHave, chunk.length - at);
      chunk.copy(body, this.#bodyHave, at, at + bodyTake);
      this.#bodyHave += bodyTake;
      at += bodyTake;
      if (this.#bodyHave < body.length) return;
      this.#body = undefined;
      this.#bodyHave = 0;
      this.#deliver(body);
    }
  }

  /** A whole frame's body, read as a message and handled; one that does not read as a message closes the channel. */
  #deliver(body: Buffer): void {
    let message: unknown;
    try {
      message = deserialize(body);
    } catch (error) {
      return this.close(new ChannelBroken(`a frame did not read: ${(error as Error).message}`));
    }
    if (!this.#isMessage(message)) return this.close(new ChannelBroken("a frame is not a message of the channel"));
    this.#handle(message);
  }

  #isMessage(value: unknown): value is Message {
    if (!value || typeof value !== "object") return false;
    const message = value as Record<string, unknown>;
    const id = () => Number.isSafeInteger(message.id);
    const target = () => (typeof message.to === "string" || Number.isSafeInteger(message.to)) && typeof message.m === "string" && Array.isArray(message.a);
    if (message.t === "call") return id() && target() && (message.r === undefined || Number.isSafeInteger(message.r));
    if (message.t === "post") return target();
    if (message.t === "ok" || message.t === "err") return id();
    return false;
  }

  #handle(message: Message): void {
    if (message.t === "ok" || message.t === "err") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      let decoded: unknown;
      try {
        decoded = this.#decode(message.t === "ok" ? message.v : message.e);
      } catch (error) {
        return pending.reject(error);
      }
      if (message.t === "ok") pending.resolve(decoded);
      else pending.reject(decoded);
      return;
    }
    if (message.t === "post" && message.m === ABORT && typeof message.to === "number") {
      const signal = this.#signals.get(message.to)?.deref();
      this.#signals.delete(message.to);
      if (signal) this.#controllers.get(signal)?.abort(this.#decodeSafe(message.a[0]));
      return;
    }
    if (message.t === "post" && message.m === RELEASE && typeof message.to === "number") {
      // The other side let go of its stand-in: what this side handed under that handle goes too.
      this.#letGo([message.to]);
      return;
    }
    const run = async (): Promise<unknown> => {
      const args = message.a.map((arg) => this.#decode(arg));
      // Decoded either way, so what it handed is released once collected here.
      const carried = message.t === "call" && message.c !== undefined ? this.#decode(message.c) : undefined;
      if (carried === undefined || !this.#within) return this.#dispatch(message.to, message.m, args);
      return this.#within(carried, () => this.#dispatch(message.to, message.m, args));
    };
    const served = message.t === "call" ? () => this.#serving.run(message.id, run) : run;
    const back = this.#reenters && message.t === "call" && message.r !== undefined ? this.#pending.get(message.r)?.context : undefined;
    const answered = back ? back(served) : served();
    if (message.t === "call") {
      answered.then(
        (value) => this.#answer(message.id, { v: value }),
        (error: unknown) => this.#answer(message.id, { e: error }),
      );
    } else answered.catch(() => {});
  }

  /** Answers call `id` with its value or its error, encoded inside the try: an answer #encode cannot carry (a cycle, a
   *  promise inside it, past its depth) fails that call alone, in the words of one that cannot serialize (#send), never
   *  this process. An error #encode cannot carry crosses as its data alone (#encodeData). */
  #answer(id: number, outcome: { v: unknown } | { e: unknown }): void {
    if (this.#closed) return;
    let message: Message;
    let handed: readonly number[] = [];
    try {
      // A thrown value that is not an Error is said as one, in its words (wordsOf: never a function's source).
      ({ message, handed } = this.#encoded((): Message => ("e" in outcome ? { t: "err", id, e: this.#encode(outcome.e instanceof Error ? outcome.e : new Error(wordsOf(outcome.e))) } : { t: "ok", id, v: this.#encode(outcome.v) })));
    } catch (error) {
      // An error read as its data alone (#encodeData, which cannot throw); one whose name or message cannot be read either,
      // and an answer, fail the call in the words of one that cannot cross. isError, as the try's instanceof may have thrown
      // (a revoked Proxy thrown) and would again.
      const asData = "e" in outcome && isError(outcome.e) ? this.#encodeData(outcome.e) : undefined;
      message = { t: "err", id, e: asData ?? this.#encodeData(new TypeError(`an answer cannot cross to the other process: ${wordsOf(error)}`)) };
    }
    if (this.#send(message)) this.#letGo(handed);
  }

  #decodeSafe(value: unknown): unknown {
    try {
      return this.#decode(value);
    } catch {
      return undefined;
    }
  }

  #dispatch(to: string | number, method: string, args: unknown[]): unknown {
    if (typeof to === "string") {
      const target = this.#targets.get(to);
      if (!target) throw new ChannelRefused(`no target ${JSON.stringify(to)} on this side of the channel`);
      return target(method, args);
    }
    const handle = this.#handles.get(to);
    if (handle === undefined) throw new ChannelRefused(`no handle ${to} on this side of the channel`);
    if (typeof handle === "function") {
      if (method !== "") throw new ChannelRefused(`handle ${to} is a function`);
      return (handle as (...args: unknown[]) => unknown)(...args);
    }
    const object = handle as { readonly value: object; readonly methods: ReadonlySet<string> };
    if (!object.methods.has(method)) throw new ChannelRefused(`handle ${to} has no method ${JSON.stringify(method)}`);
    return (object.value as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);
  }

  #hand(value: unknown): number {
    const h = this.#next++;
    this.#handles.set(h, value);
    this.#handing?.push(h);
    return h;
  }

  #encode(value: unknown, seen = new Set<object>()): unknown {
    if (value === null || typeof value !== "object") {
      if (typeof value === "function") return { [TAG]: "fn", h: this.#hand(value) } satisfies Tagged;
      if (typeof value === "symbol") return undefined;
      return value;
    }
    if (seen.has(value)) throw new TypeError("a value with a cycle cannot cross to the other process");
    seen.add(value);
    try {
      if (value instanceof Error) {
        const fields: Record<string, unknown> = {};
        // Never its name, message or stack as a field: an own enumerable one (Object.assign) would be said over the text below.
        for (const key of Object.keys(value)) if (!UNFIELDED.has(key)) fields[key] = this.#encodeData((value as unknown as Record<string, unknown>)[key]);
        // Its name, message and stack as text alone (textOf): never a function's source, which a clone would quote. Its
        // stack only beside a name and message that are text, and only under the first line they make (stackUnder).
        const name: unknown = value.name;
        const words: unknown = value.message;
        const code = codeOf(value);
        const stack = typeof name === "string" && typeof words === "string" ? stackUnder(value.stack, name, words, code) : undefined;
        return { [TAG]: "error", name: typeof name === "string" ? name : "Error", message: textOf(words), ...(stack ? { stack } : {}), fields } satisfies Tagged;
      }
      if (value instanceof AbortSignal) {
        const h = this.#next++;
        const signal = value;
        if (!signal.aborted) {
          const listener = () => {
            this.#handedSignals.delete(h);
            // From a listener, with no caller to tell: a reason that cannot cross (a cycle a clone keeps, one past the
            // frame) aborts the other side's signal with one in fixed words, never a throw that reaches the process.
            if (!this.tryPost(h, ABORT, [this.#encodeData(signal.reason)])) this.tryPost(h, ABORT, [this.#encodeData(new Error(ABORT_UNCARRIED))]);
          };
          signal.addEventListener("abort", listener, { once: true });
          this.#handedSignals.set(h, { signal, listener });
          this.#handing?.push(h);
        }
        return { [TAG]: "signal", h, aborted: signal.aborted, ...(signal.aborted ? { reason: this.#encodeData(signal.reason) } : {}) } satisfies Tagged;
      }
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) return value;
      if (Array.isArray(value)) return value.map((item) => this.#encode(item, seen));
      if (value instanceof Map) return new Map([...value].map(([k, v]) => [this.#encode(k, seen), this.#encode(v, seen)]));
      if (value instanceof Set) return new Set([...value].map((v) => this.#encode(v, seen)));
      if (value instanceof Promise) throw new TypeError("a promise cannot cross to the other process inside a value");
      const data: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        const member = (value as Record<string, unknown>)[key];
        if (typeof member === "function" && !isPlain(value)) continue;
        data[key] = this.#encode(member, seen);
      }
      if (isPlain(value) || !hasMethods(value)) return data;
      const methods = methodsOf(value);
      return { [TAG]: "obj", h: this.#hand({ value, methods: new Set(methods) }), data, methods, ...(isAsyncIterator(value, methods) ? { ai: true as const } : {}) } satisfies Tagged;
    } finally {
      seen.delete(value);
    }
  }

  /** `value` as data alone: an error's fields and an abort's reason never carry a handle. */
  #encodeData(value: unknown): unknown {
    if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
    // Never a throw: an error whose name or message cannot be read (a getter that throws), and a value that cannot be
    // cloned, are no data.
    try {
      if (value instanceof Error) return { [TAG]: "error", name: typeof value.name === "string" ? value.name : "Error", message: textOf(value.message), fields: {} } satisfies Tagged;
      return deserialize(serialize(value));
    } catch {
      return undefined;
    }
  }

  #decode(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) return value;
    if (Array.isArray(value)) return value.map((item) => this.#decode(item));
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [this.#decode(k), this.#decode(v)]));
    if (value instanceof Set) return new Set([...value].map((v) => this.#decode(v)));
    const tagged = value as Partial<Tagged>;
    const tag = (tagged as Record<string, unknown>)[TAG];
    if (tag === undefined) {
      const out: Record<string, unknown> = {};
      for (const [key, member] of Object.entries(value)) own(out, key, this.#decode(member));
      return out;
    }
    const h = (tagged as { h?: unknown }).h;
    // A handed function's call that nobody awaits (a listener the other side fires and forgets) must not leave an
    // unhandled rejection once the channel closed: the caller that awaits it still gets the error.
    const quiet = (made: Promise<unknown>): Promise<unknown> => {
      made.catch(() => undefined);
      return made;
    };
    if (tag === "fn" && Number.isSafeInteger(h)) {
      const fn = (...args: unknown[]) => quiet(this.call(h as number, "", args));
      // Once nothing here holds the stand-in, the other side lets go of the function.
      this.#released.register(fn, h as number);
      return fn;
    }
    if (tag === "obj" && Number.isSafeInteger(h)) {
      const { data, methods, ai } = tagged as { data?: unknown; methods?: unknown; ai?: unknown };
      if (!data || typeof data !== "object" || !Array.isArray(methods)) throw new ChannelRefused("a handed object is not one");
      const out = this.#decode(data) as Record<string, unknown>;
      // One token every method holds: the object is let go of once neither it nor any of its methods is held here.
      const kept = {};
      for (const name of methods) if (typeof name === "string") own(out, name, (...args: unknown[]) => (void kept, quiet(this.call(h as number, name, args))));
      this.#released.register(kept, h as number);
      // Its own async iterator there, its own here: `for await` calls the stand-in's next(), and an early break its return().
      if (ai === true) Object.defineProperty(out, Symbol.asyncIterator, { value: function (this: unknown) { return this; }, writable: true, configurable: true });
      return out;
    }
    if (tag === "signal" && Number.isSafeInteger(h)) {
      const controller = new AbortController();
      const { aborted, reason } = tagged as { aborted?: unknown; reason?: unknown };
      if (aborted) controller.abort(this.#decode(reason));
      else {
        this.#controllers.set(controller.signal, controller);
        this.#signals.set(h as number, new WeakRef(controller.signal));
        this.#released.register(controller.signal, h as number);
      }
      return controller.signal;
    }
    if (tag === "error") {
      const { name, message, stack, fields } = tagged as { name?: unknown; message?: unknown; stack?: unknown; fields?: unknown };
      const type = typeof name === "string" ? ERRORS.get(name) : undefined;
      const error = (type ? Object.create(type.prototype) : new Error()) as Error;
      Object.defineProperty(error, "message", { value: String(message ?? ""), writable: true, configurable: true });
      Object.defineProperty(error, "name", { value: typeof name === "string" ? name : "Error", writable: true, configurable: true });
      if (typeof stack === "string") Object.defineProperty(error, "stack", { value: stack, writable: true, configurable: true });
      if (fields && typeof fields === "object") {
        for (const [key, member] of Object.entries(fields)) {
          const made = this.#decode(member);
          // An accessor, which no print reads, a crash report's among them.
          if (type?.unprinted?.includes(key)) Object.defineProperty(error, key, { get: () => made, enumerable: true, configurable: true });
          else own(error as unknown as Record<string, unknown>, key, made);
        }
      }
      return error;
    }
    throw new ChannelRefused("a value carries a tag the channel does not know");
  }
}
