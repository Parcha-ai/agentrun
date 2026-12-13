import type { IncomingMessage, ServerResponse } from "node:http";
import { type ChatGPTPlan, PlanSignInRefused, SIGN_OUT_UNCONFIRMED } from "../chatgpt-plan.js";
import { ClaudeLoginRefused, type ClaudeLoginSignOut, type ClaudeLoginView } from "../claude-login.js";
import { ApiError } from "../errors.js";
import type { Json } from "../validate.js";

interface LoginDeps {
  readonly plan: Pick<ChatGPTPlan, "view" | "startSignIn" | "finishSignIn" | "signOut">;
  planNow(): Promise<void>;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
  loginActions(): {
    view(): Promise<ClaudeLoginView>;
    turnOn(body: unknown): Promise<ClaudeLoginView>;
    turnOff(): Promise<ClaudeLoginView>;
    start(): Promise<ClaudeLoginView>;
    signOut(): Promise<ClaudeLoginSignOut>;
  };
}

/** A sign-in step's answer; its refusal (a stale or bad pasted address, no sign-in waiting, OpenAI's no) a 400 in words. */
async function planStep<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof PlanSignInRefused) throw new ApiError("bad_request", error.message);
    throw error;
  }
}

function rethrowLoginError(error: unknown): never {
  if (error instanceof ClaudeLoginRefused) throw new ApiError(error.code, error.message);
  throw error;
}

export function loginRoutes({ plan, planNow, bodyOf, send, loginActions }: LoginDeps) {
  // The ChatGPT sign-in (chatgpt-plan.ts): a step it refuses is 400 in its words; its token is in no answer.
  async function getChatGPTSignIn(res: ServerResponse) {
    await planNow();
    return send(res, 200, plan.view());
  }

  async function startChatGPTSignIn(res: ServerResponse) {
    return send(res, 200, await planStep(() => plan.startSignIn()));
  }

  async function finishChatGPTSignIn(req: IncomingMessage, res: ServerResponse) {
    const body = (await bodyOf(req)) as { redirect_url?: unknown };
    return send(res, 200, await planStep(() => plan.finishSignIn(body?.redirect_url)));
  }

  async function signOutChatGPT(res: ServerResponse) {
    const { revoked } = await plan.signOut();
    return send(res, 200, revoked ? { revoked } : { revoked, message: SIGN_OUT_UNCONFIRMED });
  }

  // AgentRun's own login removed, the mode off. This machine's own login is refused in words.
  async function signOutClaudeLogin(res: ServerResponse) {
    try {
      return send(res, 200, await loginActions().signOut(), { "cache-control": "no-store" });
    } catch (error) {
      rethrowLoginError(error);
    }
  }

  // Claude Code's login on this machine (claude-login.ts): only its status is read, by asking the CLI.
  async function claudeLogin(name: string, req: IncomingMessage, res: ServerResponse) {
    const body = name === "turnOnClaudeLogin" ? await bodyOf(req) : undefined;
    const actions = loginActions();
    try {
      const view = name === "getClaudeLogin" ? await actions.view() : name === "turnOnClaudeLogin" ? await actions.turnOn(body) : name === "turnOffClaudeLogin" ? await actions.turnOff() : await actions.start();
      return send(res, 200, view, { "cache-control": "no-store" });
    } catch (error) {
      rethrowLoginError(error);
    }
  }

  return { getChatGPTSignIn, startChatGPTSignIn, finishChatGPTSignIn, signOutChatGPT, signOutClaudeLogin, claudeLogin };
}
