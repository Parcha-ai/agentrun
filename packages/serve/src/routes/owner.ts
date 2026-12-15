import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenViewers } from "../browser-live.js";
import { ApiError, invalid } from "../errors.js";
import { MAX_CANDIDATES } from "../import.js";
import type { setupImport } from "../jobs/setup-import.js";
import { type Owner, passwordProblem, SESSION_MS } from "../owner.js";
import { isJson, ownerCookie, ownerCookieName, ownOrigin, sessionsAtEveryPort, signedIn } from "../page.js";
import { secretsWritableFields } from "../secret-writes.js";
import { type Json, unknownFields } from "../validate.js";

const SESSION_S = SESSION_MS / 1000;

interface OwnerRouteDeps {
  readonly boundLoopback: boolean;
  readonly offersImport: boolean;
  readonly setup: Pick<ReturnType<typeof setupImport>, "choice" | "stopCount" | "importAtSetup" | "countSessions" | "count" | "state">;
  readonly viewers: Pick<OpenViewers, "recheck">;
  startToken(header: string | undefined, req: IncomingMessage): boolean;
  clientOf(req: IncomingMessage): string;
  sayForwarded(req: IncomingMessage): void;
  authFailed(route: string, reason: string): void;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string | string[]>): void;
}

export function ownerRoutes(deps: OwnerRouteDeps) {
  const { startToken, bodyOf, offersImport, viewers, clientOf, authFailed, sayForwarded, send } = deps;

  /** A read only this server's page makes: the browser says so (Sec-Fetch-Site), or its Origin is this server's. A
   *  same-origin GET carries no Origin and no body, so fromPage's checks would refuse the page itself. */
  function pageRead(req: IncomingMessage): void {
    if (req.headers["sec-fetch-site"] === "same-origin" || req.headers.origin?.toLowerCase() === ownOrigin(req)) return;
    throw new ApiError("forbidden", "this read must come from this server's page");
  }

  /** A write from the page: this server's own origin and a JSON body. A cookie never makes one from anywhere else. */
  function fromPage(req: IncomingMessage): void {
    if (req.headers.origin?.toLowerCase() !== ownOrigin(req)) throw new ApiError("forbidden", "this write must come from this server's page");
    if (!isJson(req)) throw new ApiError("unsupported_media_type", "the body must be application/json");
  }

  function requireSignedInPage(req: IncomingMessage, me: Owner): void {
    fromPage(req);
    if (!signedIn(req, me)) throw new ApiError("unauthenticated", "this browser is not signed in");
  }

  /** The body's one field `name`, a password: 422 on any other field, or on one the rules refuse. */
  async function passwordIn(req: IncomingMessage, allowed: readonly string[], check = true): Promise<{ password: string; body: Json }> {
    const body = await bodyOf(req);
    const issues = unknownFields(body, allowed);
    const problem = check ? passwordProblem(body.password) : typeof body.password === "string" && Buffer.byteLength(body.password) <= 1024 ? undefined : "password is text, at most 1024 bytes";
    if (problem) issues.push({ field: "password", reason: body.password === undefined ? "missing" : "invalid", message: problem });
    if (issues.length) throw invalid(issues);
    return { password: body.password as string, body };
  }

  /** POST /v2/setup, POST /v2/setup/code, POST /v2/auth/sign-in, POST /v2/auth/sign-out, POST /v2/auth/sign-out-everywhere and GET
   *  /v2/auth/session, answered before any credential: their own checks are the setup code (or the token), the password,
   *  and the session. */
  return async function ownerRoute(req: IncomingMessage, res: ServerResponse, path: string, me: Owner): Promise<void> {
    const method = path === "/auth/session" || path === "/setup/import" ? "GET" : "POST";
    if (req.method !== method) throw new ApiError("method_not_allowed", `${req.method} is not a method of /v2${path}`, {}, { allow: method });
    switch (path) {
      case "/setup": {
        const byToken = req.headers.authorization !== undefined;
        if (byToken && !startToken(req.headers.authorization, req)) throw new ApiError("unauthenticated", "the Bearer here is the server's token, or none", {}, { "www-authenticate": "Bearer" });
        if (!byToken) fromPage(req);
        const { password, body } = await passwordIn(req, ["password", "code", "import"]);
        // The owner's choice: the projects to import, by the ids the offer named them with (GET /v2/setup/import's
        // candidates); `true` is every project, as before; `false`, none named or the field left out is no import.
        const named = Array.isArray(body.import) ? (body.import as unknown[]) : undefined;
        if (body.import !== undefined && typeof body.import !== "boolean" && !(named && named.length <= MAX_CANDIDATES && named.every((id) => typeof id === "string" && /^imp-[0-9a-f]{32}$/.test(id))))
          throw invalid([{ field: "import", reason: "wrong_type", message: `import is true, false, or at most ${MAX_CANDIDATES} of the project ids GET /v2/setup/import names` }]);
        const chosen = named ? [...new Set(named as string[])] : undefined;
        const takes = body.import === true || (chosen !== undefined && chosen.length > 0);
        if (takes && !offersImport) throw invalid([{ field: "import", reason: "not_allowed", message: "Only a server on this machine (no public address, on loopback) imports its sessions at setup: run the import command where they are." }]);
        // The owner's yes, on the box ticked, is kept with the owner: written durably before the password, so a setup that
        // cannot keep it sets no owner and can be tried again, and taken back if the password is not written.
        const along = takes ? deps.setup.choice(chosen) : undefined;
        // The server's API token stands in for the code in the code field too (on Render it is in the Environment tab, the
        // code only in the log), compared as the header is, in constant time; a wrong one counts as a wrong code.
        const tokenAsCode = typeof body.code === "string" && body.code !== "" && startToken(`Bearer ${body.code}`, req);
        const made = await me.setFirst(password, body.code, byToken || tokenAsCode, along);
        if (made === "exists") throw new ApiError("forbidden", "this server has its owner, or is being set up: sign in");
        if (made === "missing") throw new ApiError("forbidden", "this server's setup takes the setup code in its log: send it as code");
        if (made === "wrong") throw new ApiError("forbidden", "that is not the setup code in the server's log");
        if (made === "new") throw new ApiError("forbidden", "that setup code expired, or five wrong tries voided it: a new one is in the server's log");
        // A new password ends every session from before (a reset in another process cleared the old one).
        viewers.recheck();
        // The count is for the offer, now answered: it stops.
        deps.setup.stopCount();
        // Only on a choice made: the owner, now set, asked for it. It runs after the answer; agents arrive as it goes.
        if (takes) void deps.setup.importAtSetup();
        return send(res, 201, { signed_in: true, ...(takes ? { importing: true } : {}) }, { "set-cookie": ownerCookie(req, me.session(), SESSION_S) });
      }
      // A setup code to use, asked for with no credential (the person at the Setup code field, or whoever started the
      // server for them): a new one goes to the log only when the last is expired or spent; one still good is kept, so
      // this request never voids a link someone holds. The answer says which and when it runs out, never the code.
      // No origin check and no rate limit, unlike setup and sign-in: the documented caller is a bare curl, the answer
      // holds nothing secret, and all a caller gets is at most one log line per code's 30 minutes. Counting asks with
      // sign-in tries would let one visitor behind a shared proxy hold the button shut for everyone.
      case "/setup/code": {
        if (me.hasPassword()) throw new ApiError("forbidden", "this server has its owner: sign in");
        const code = me.renewSetupCode();
        if (!code) throw new ApiError("forbidden", "no setup code to give: this server's setup takes no code, or its password is being set now");
        return send(res, 200, { printed: code.printed, expires_at: new Date(code.until).toISOString() });
      }
      case "/setup/import": {
        // No offer is an answer, `{ offer: false }`, never a 404: the console reads this on its first page, and a browser
        // logs every 404 as an error.
        // Before the owner is set, to the setup page: none on a server that cannot import, else that it can (202 while it
        // counts), and then how many projects and sessions it would and the projects to choose from (`candidates`, the
        // latest active first, at most MAX_CANDIDATES), or null for each count when the count failed.
        if (!me.hasPassword()) {
          pageRead(req);
          if (!offersImport) return send(res, 200, { offer: false });
          deps.setup.countSessions();
          const count = deps.setup.count;
          if (count?.state === "counted") return send(res, 200, { projects: count.projects, sessions: count.sessions, candidates: count.candidates });
          if (count?.state === "failed") return send(res, 200, { projects: null, sessions: null });
          return send(res, 202, { counting: true });
        }
        // After, to the signed-in owner: the import asked for at setup, running, done or stopped, or none asked.
        if (!signedIn(req, me)) throw new ApiError("not_found", "no route /v2/setup/import");
        return send(res, 200, deps.setup.state ?? { offer: false });
      }
      case "/auth/sign-in": {
        fromPage(req);
        // The body first: the limit's place is taken only for the password's check, so a body sent slowly holds nothing
        // of the limit (the request's own timeout bounds it, as on any route).
        const { password } = await passwordIn(req, ["password"], false);
        if (!me.hasPassword()) throw new ApiError("forbidden", "this server has no password yet: set it on the setup page");
        // Never refused for good (owner.ts SignInLimit): a try past the limit is told how long to wait, a minute at most.
        const allowed = me.signIns.allow(clientOf(req));
        if (!allowed.ok) {
          const seconds = Math.ceil(allowed.retryAfterMs / 1000);
          throw new ApiError("rate_limited", `too many sign-ins ${allowed.by === "address" ? "from this address" : "on this server"}; try again in ${seconds} s`, { retry_after_ms: allowed.retryAfterMs }, { "retry-after": String(seconds) });
        }
        if (allowed.untracked) authFailed("/v2/auth/sign-in", "sign_in_table_full");
        // The try holds its place in the server's count while the password is checked: a wrong one is charged.
        let wrong = false;
        try {
          wrong = !(await me.check(password));
        } finally {
          allowed.done(wrong);
        }
        if (wrong) {
          authFailed("/v2/auth/sign-in", "wrong_password");
          throw new ApiError("unauthenticated", "that is not the password");
        }
        sayForwarded(req);
        return send(res, 200, { signed_in: true }, { "set-cookie": ownerCookie(req, me.session(), SESSION_S) });
      }
      // This browser: its session revoked on the server (a copy of its cookie is no session either) and its cookie
      // cleared; every other browser's session left as it is. A viewer watching with it is cut off. Its sessions at this
      // server's other ports go too (page.ts sessionsAtEveryPort: a browser sends a host's cookies to every port), each
      // name cleared; a cookie this server did not make (another server's on the same host) is left as it is.
      case "/auth/sign-out": {
        requireSignedInPage(req, me);
        const ended = sessionsAtEveryPort(req).filter(({ value }) => me.valid(value));
        for (const { value } of ended) me.revoke(value);
        viewers.recheck();
        const names = new Set([ownerCookieName(req), ...ended.map(({ name }) => name)]);
        return send(res, 200, { signed_out: true }, { "set-cookie": [...names].map((name) => ownerCookie(req, "", 0, name)) });
      }
      // Every browser and phone: the sessions' epoch moves on, so every cookie made before is none, this one's too.
      case "/auth/sign-out-everywhere": {
        requireSignedInPage(req, me);
        me.signOutEverywhere();
        viewers.recheck();
        return send(res, 200, { signed_out: true }, { "set-cookie": ownerCookie(req, "", 0) });
      }
      case "/auth/session": {
        // Before the owner's password is set: whether setup takes the printed code (a server at a public address, or on a non-loopback listener), so
        // the page asks for it when opened with no link. Never the code itself.
        const set = me.hasPassword();
        // secrets_writable: whether this browser may save a secret (secret-writes.ts mayWriteSecrets, the dispatch check's
        // own rule), so the console offers a paste only where it would be taken. Answered before the page marks the
        // request, so its facts are read here: accounts are on, and its session is its password's.
        const writable = secretsWritableFields({ accounts: true, passwordSession: signedIn(req, me), consoleSession: false, token: req.headers.authorization !== undefined && !signedIn(req, me), loopbackBound: deps.boundLoopback });
        return send(res, 200, { accounts: true, password_set: set, signed_in: signedIn(req, me), ...writable, ...(set ? {} : { setup_code: !me.openSetup }) });
      }
    }
    throw new ApiError("not_found", `no route /v2${path}`);
  };
}
