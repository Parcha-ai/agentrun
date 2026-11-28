import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ChatGPTSignIn, WhatRunsHere } from "@/components/ChatGPTSignIn";
import { ProviderIcon } from "@/components/ProviderIcon";
import { KEY_ADVICE, KeyForm } from "@/components/KeysPage";
import { RunError } from "@/components/RunError";
import { Button } from "@/components/ui/button";
import { isPlanModel, planRuns } from "@/lib/chatgpt";
import { type Capabilities, type Client, ClientError } from "@/lib/client";
import type { HarnessInfo } from "@/lib/models";
import { withoutRoutePrefix } from "@/lib/routePrefix";
import { secretLabel, type SecretsWhyNot, WHY_NOT_WORDS } from "@/lib/secrets";
import type { ApiError, ChatGPTView, ToolKey } from "@/lib/v2";

/** What names a gateway's model: serve's own words for it (chooseModel), which ModelKeyCard.chatgpt.test holds them to. */
const GATEWAY_NAMES_NONE = "Name the gateway's model in AGENT_MODEL where AgentRun starts, or pick its models in Settings → Model keys → Use a model gateway.";

const apiError = (e: unknown): ApiError => (e instanceof ClientError ? e.toApiError() : { code: "network", message: e instanceof Error ? e.message : String(e), retryable: false });

/** The first screen's card while capabilities' `models.ready` is false: no agent that names no model runs here yet. With
 *  `needs` `key`, it offers the server's model keys (GET /settings/tool-keys, `kind: "model"`) and saves the one picked
 *  through PUT /settings/tool-keys/{id}, with KeysPage's form, which never holds a value; `onSaved` reads the
 *  capabilities again, and the card goes once they say ready. With `needs` `model`, the server's AGENT_MODEL is the
 *  problem, which no key fixes: it says so. `model` is the server's default (`models.default`): when it names a
 *  provider among the keys (AGENT_MODEL set, its provider's key missing), only that key runs it, so the card offers that
 *  one alone and names the model. */
/** `plan`: the server's ChatGPT sign-in (GET /settings/chatgpt), null on a server without it. Offered, the card leads with
 *  "Continue with ChatGPT", the keys behind "Add a key" beside it; `onPlan` hears each state the sign-in moves to (the
 *  page keeps the card while one waits), and once signed in the card says who and OpenAI's words on usage until `onDone`.
 *  `harnesses`: the capabilities' harnesses, listed as what runs here. On a gateway server (`source` `gateway`) whose
 *  default isn't the plan's, neither the sign-in nor a key runs an agent: the card says what does, the gateway's model,
 *  or why serve refuses the gateway's address (GET /v2/settings/model-gateway's `problem`), read again with each new read
 *  of the capabilities (`capsRead`, a new value each time: an address fixed at a restart then stops reading refused). */
export function ModelKeyCard({ v2, needs, model, onSaved, writable, whyNot = "sign_in", plan, onPlan, onDone, harnesses, source, routePrefix, capsRead }: { v2: Client; needs?: "key" | "model" | null; model?: string | null; onSaved?: () => void; writable: boolean; whyNot?: SecretsWhyNot; plan?: ChatGPTView | null; onPlan?: (v: ChatGPTView) => void; onDone?: () => void; harnesses?: readonly HarnessInfo[]; source?: Capabilities["models"]["source"]; routePrefix?: string | null; capsRead?: unknown }) {
  const [rows, setRows] = useState<ToolKey[] | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const [planView, setPlanView] = useState(plan ?? null);
  useEffect(() => { setPlanView(plan ?? null); }, [plan]);
  const [keysOpen, setKeysOpen] = useState(false);
  const asked = useRef(0);
  // The plan's own model (chatgpt/<id>, the default once signed in, or AGENT_MODEL's) names no key, also behind a gateway,
  // which sends it under its route prefix (agent-model/chatgpt/<id>).
  const planDefault = isPlanModel(withoutRoutePrefix(model, routePrefix));
  // Behind a gateway, a default that isn't the plan's runs on the gateway alone: signing in gives no default there (serve's
  // settingsModel) and the provider keys are not used, so neither is offered. What stops it is the gateway's: an address
  // serve refuses (GET /v2/settings/model-gateway's `problem`, a run's words), or no model named. Until that view is read
  // (undefined, also when the read fails) the two look alike, so the card names no fix.
  const onGateway = source === "gateway" && needs === "key" && !planDefault;
  const [gateway, setGateway] = useState<{ problem: string | null; fromEnv: boolean } | undefined>(undefined);
  useEffect(() => {
    if (!onGateway) return;
    let live = true;
    v2.modelGateway().then((v) => { if (live) setGateway({ problem: v.problem, fromEnv: v.source === "env" }); }, () => { if (live) setGateway(undefined); });
    return () => { live = false; };
  }, [v2, onGateway, capsRead]);
  const load = () => {
    const n = ++asked.current;
    v2.listToolKeys()
      .then((v) => { if (n === asked.current) { setRows(v.keys.filter((k) => k.kind === "model")); setLoadError(null); } })
      .catch((e) => { if (n === asked.current) setLoadError(apiError(e)); });
  };
  useEffect(() => { if (needs !== "model" && !onGateway) load(); }, [v2, needs, onGateway]); // eslint-disable-line react-hooks/exhaustive-deps
  // The default's provider, when the server's default names one of these keys: that key alone runs it. The plan's model
  // names none. A gateway's other defaults keep the prefix as their "provider", which names no key either.
  const provider = model?.includes("/") && !planDefault ? model.slice(0, model.indexOf("/")) : undefined;
  const required = rows?.find((k) => k.id === provider);
  const offered = required ? [required] : rows;
  const picked = rows?.find((k) => k.id === pick);
  // The fields this card may set: any not set in the environment (its secret, "model:<KEY>", says), which wins.
  const own = picked?.fields.filter((f) => picked.secrets.find((s) => secretLabel(s.name) === f.name)?.source !== "env") ?? [];
  // The ChatGPT sign-in, offered where it gives the server its model: not for a default the server names (AGENT_MODEL),
  // which only its provider's key runs. Offered, the keys wait behind "Add a key".
  const planOffered = !!planView && needs !== "model" && !provider && !onGateway;
  const keysShown = needs !== "model" && !onGateway && (!planOffered || keysOpen);
  const moved = (v: ChatGPTView) => { setPlanView(v); onPlan?.(v); };
  const whatRuns = harnesses && <WhatRunsHere harnesses={harnesses} />;

  // The first sign-in: who, and OpenAI's words on usage, until the person is done with them.
  if (planOffered && planView.state === "signed_in") return (
    <section className="border-b bg-card px-5 py-5 md:px-8" aria-label="Model key">
      <div className="flex gap-3">
        <ProviderIcon id="openai" className="mt-1" />
        <div className="min-w-0 flex-1 space-y-3">
          <h2 className="text-prose font-semibold">Signed in with ChatGPT</h2>
          <ChatGPTSignIn v2={v2} view={planView} onView={moved} />
          {whatRuns}
          <Button type="button" size="sm" onClick={() => onDone?.()}>Done</Button>
        </div>
      </div>
    </section>
  );

  return (
    <section className="border-b bg-card px-5 py-5 md:px-8" aria-label="Model key">
      <div className="flex gap-3">
        <KeyRound className="mt-1 size-4 shrink-0 text-warning-text" aria-hidden />
        <div className="min-w-0 flex-1 space-y-3">
          <h2 className="text-prose font-semibold">{needs === "model" ? "This server's default model doesn't run" : onGateway ? (gateway?.problem ? "This server's model gateway is refused" : gateway && !model ? "Name the gateway's model to run agents" : "This server's model gateway runs no model yet") : planOffered ? "Sign in with ChatGPT or add a model key to run agents" : "Add a model key to run agents"}</h2>
          {needs === "model"
            ? <p className="text-body text-muted-foreground">The server's AGENT_MODEL names a model it doesn't know, so an agent that names no model can't run. Set AGENT_MODEL to a provider/model-id where the server starts, or name a model in each agent.</p>
            : onGateway
            ? gateway?.problem
              ? <>
                  <p className="text-body text-muted-foreground">AgentRun refuses the address of this server's model gateway, so an agent that names no model can't run:</p>
                  <p className="font-mono text-small text-warning-text" role="status">{gateway.problem}</p>
                  <p className="text-body text-muted-foreground">{gateway.fromEnv ? "It is set where AgentRun starts (AGENT_MODEL_BASE_URL): change it there." : "Change it in Settings → Model keys → Use a model gateway."}</p>
                </>
              : gateway && !model
              ? <p className="text-body text-muted-foreground">This server sends its models to a gateway and names none of them, so an agent that names no model can't run. {GATEWAY_NAMES_NONE}</p>
              : <p className="text-body text-muted-foreground">This server sends its models to a gateway, and an agent that names no model can't run there yet. Settings → Model keys → Use a model gateway says why.</p>
            : required
            ? <p className="text-body text-muted-foreground">This server's default model is <span className="inline-flex items-center gap-1.5 align-bottom font-mono"><ProviderIcon id={model!} kind="model" />{model}</span>, and no {required.label} key is set, so an agent that names no model can't run. Save the {required.label} key: such an agent then runs on that model.</p>
            : planOffered
            ? <>
                <p className="text-body text-muted-foreground">This server has no model yet, so an agent that names no model can't run.</p>
                <ChatGPTSignIn v2={v2} view={planView} onView={moved} writable={writable} whyNot={whyNot}
                  beside={<Button type="button" size="sm" aria-expanded={keysOpen} onClick={() => setKeysOpen((open) => !open)}>Add a key</Button>} />
                <p className="text-body text-muted-foreground">{planRuns(source, model, routePrefix)}</p>
                {keysOpen && <p className="text-body text-muted-foreground">{KEY_ADVICE}</p>}
              </>
            : <><p className="text-body text-muted-foreground">No model provider's key is set on this server, so an agent that names no model can't run. Save one: such an agent then runs on that provider's everyday model.</p>
              <p className="text-body text-muted-foreground">{KEY_ADVICE}</p></>}
          {keysShown && loadError && (
            <div role="alert">
              <p className="font-mono text-body text-destructive-text">The keys could not be read: {loadError.code}: {loadError.message}</p>
              <Button type="button" onClick={load} size="sm" className="mt-2">Try again</Button>
            </div>
          )}
          {keysShown && rows && !writable && <p className="text-body" role="status">{WHY_NOT_WORDS[whyNot]}</p>}
          {keysShown && rows && writable && (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Provider">
              {offered!.map((k) => (
                <Button key={k.id} size="sm" variant={pick === k.id ? "solid" : "primary"} aria-pressed={pick === k.id} onClick={() => { setPick(pick === k.id ? null : k.id); setProblem(null); }}><ProviderIcon id={k.id} />{k.label}</Button>
              ))}
            </div>
          )}
          {keysShown && picked && writable && (own.length
            ? <KeyForm key={picked.id} tool={picked} fields={own} onCancel={() => setPick(null)}
                onSave={async (values) => {
                  setProblem(null);
                  try { await v2.saveToolKey(picked.id, values); } catch (e) {
                    if (e instanceof ClientError && e.status === 422) return e;
                    setProblem(apiError(e));
                    return null;
                  }
                  setPick(null);
                  load();
                  onSaved?.();
                  return null;
                }} />
            : <p className="text-body text-muted-foreground">The server sets the {picked.label} key when it starts: change it there.</p>)}
          {problem && <div className="border"><RunError error={problem} title="The key was not saved" /></div>}
          {whatRuns}
          <p className="text-small text-muted-foreground">Every key is in <a className="underline underline-offset-2 hover:text-foreground" href="#/settings/keys">Settings</a>, and so is a model gateway you already run (LiteLLM or another): Use a model gateway.</p>
        </div>
      </div>
    </section>
  );
}
