import { CLI_UNCONFINED, strictProcesses } from "../process-confinement.js";
import { RemoteConnectors, checkedPrepared, openRemoteSession, remoteResult } from '../native/remote.js';
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nativeEnvironment } from "../native/environment.js";
import { servesOthersRefusal } from "../serves-others-refusal.js";
// A native job participates in the existing claim/journal/end-of-run contract. Native side effects are never replayed
// after an uncertain send. The original directory/configuration is untouched; pinned saved instructions and learned context are additive.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { ROOT_CONVERSATION_ID, type StorageWrite } from '@earendil-works/pi-durable';
import { nativeOf, nativeModelOverrides, nativeExecutionOverrides, NATIVE_MODEL_SETTINGS_UNSUPPORTED, NATIVE_EXECUTION_SETTINGS_UNSUPPORTED, NATIVE_TOOL_BUDGET_UNSUPPORTED } from '../native/binding.js';
import { launchNative } from '../native/connection.js';
import { openNativeSession } from '../native/runtime.js';
import { discoverNative } from '../native/discovery.js';
import { snapshotNativeInstructions, withSavedNativeInstructions } from '../native/instructions.js';
import type { NativeBinding, NativeEvent, NativeResult, NativeSession, NativeUsage } from '../native/types.js';
import {isNativeRuntime,NATIVE_RUNTIME_FACTS} from '../native/runtimes.js';
import type { RunLaunch } from '../run-launch.js';
import { inputMessage } from '../run-manifest.js';
import { outputContract, outputMiss, outputRetryWords } from '../answer-json.js';
import { cutStrings, redactedOutput } from '../key-refusal.js';
import type { Store, RunPatch } from '../store/store.js';
import { learningEndOfRun } from './learning-end.js';
import { runPathMetricsOverStore } from '../store-reads/learning.js';
import { reflectRequestId } from './end-of-run.js';
import { journalEntries } from './journal-reader.js';
import { HOST_PHASE } from '../timeline/index.js';
import { KINDS } from './journal-kinds.js';
import { servedCheckOf } from '../learning-judge.js';
import { servedLearning } from './learning-served.js';
import { agentOfRun, tracedOwner, written } from '../otel/genai.js';
import type { RunTrace } from '../otel/tracer.js';
import type { ModelUsage } from '@parcha/agentrun-kernel';
import { claimTrace, endingTrace } from './loop-trace.js';
import { bookedSpend, cliRunMetrics } from './metrics.js';
import { CONTINUE_WORDS, NO_ANSWER_WORDS, stopEnd, type AlsoRow, type Claim, type LoopFactory } from './loop-contract.js';
import { LoopStop } from './loop/loop-stop.js';
import { END_PATCH_MS, END_PATCH_UNKNOWN, REAL_TIMER } from './loop.js';
import { storeSecrets } from './store-secrets.js';
import { runnerSecrets, mustHold } from './redact.js';
import { secretRedactor } from './redact.js';
import type { AdapterSpecDeps } from './adapter-run-spec.js';

/** A local native run claimed by a runner that can't show its server serves no one else (servesOthersRefusal, the shared
 *  rule on what the runner knows of its server): the run-start check's words (server.ts), as this refusal holds the same
 *  rule at the claim; the claim's refusal then says why (nativeLocalServesOthers). */
export const NATIVE_LOCAL_SERVES_OTHERS='Native connections run only on an AgentRun server bound to loopback on the source machine, without a public URL.';
/** The claim's refusal: the run-start check's words, then why: the variable, where the runner's environment says its server
 *  serves others; else why it can't show that its server serves no one else. */
export const nativeLocalServesOthers=({byEnv,why}:{byEnv:boolean;why:string}):string=>`${NATIVE_LOCAL_SERVES_OTHERS} ${byEnv?"This runner's environment says its server serves others":"This runner can't show that its server serves no one else"}: ${why}.`;
const ROOT=ROOT_CONVERSATION_ID;
const MARK='agentrun.native';
const pendingProjects=new Set<string>();
class NativeProjectBusy extends Error {}
/** A native run whose task gave no answer, and none when asked to go on: it fails with no answer (cause no_answer). */
class NoAnswer extends Error {constructor(){super(NO_ANSWER_WORDS);}}

/** One source directory at a time, across this runner's claims and other local runner processes. A stale process's
 * lock is not stolen: uncertain native side effects require the owner to inspect the source project first. */
async function lockProject(data:string,target:NativeBinding,runId:string):Promise<()=>Promise<void>>{
 const key=createHash('sha256').update(target.remote ? `${target.remote.connector_id}:${target.machine_id}:${target.project}` : target.project).digest('hex');
 if(pendingProjects.has(key))throw new NativeProjectBusy('Another native run is using this project.');
 pendingProjects.add(key);
 const root=join(data,'native-locks');const path=join(root,key);
 try{await mkdir(root,{recursive:true});await mkdir(path);await writeFile(join(path,'owner.json'),JSON.stringify({pid:process.pid,run_id:runId}));}
 catch(error){pendingProjects.delete(key);
  if((error as NodeJS.ErrnoException).code==='EEXIST'){
   try{const owner=JSON.parse(await readFile(join(path,'owner.json'),'utf8'));process.kill(owner.pid,0);throw new NativeProjectBusy('Another native run is using this project.');}catch(held){if(held instanceof NativeProjectBusy)throw held;}
  }
  throw new Error('The source project is locked by another native run. Wait for it; after a runner crash inspect the project and remove its stale native-locks entry before starting again.',{cause:error});}
 return async()=>{pendingProjects.delete(key);await rm(path,{recursive:true,force:true});};
}


export function createNativeLoop(launch:RunLaunch,host:AdapterSpecDeps):LoopFactory{
 return deps=>{
 const held=mustHold(deps.redact,'A native loop');
 const stop=new LoopStop('latest');const abort=new AbortController();let session:NativeSession|undefined;
 const signal=AbortSignal.any([deps.signal,abort.signal]);
 return {
 command:async()=>({refused:'Native jobs support stop and cancel. Start a new run for another task; in-session steering and approvals are unavailable.'}),
 stop:async(reason)=>{
  stop.move({type:'stop',reason});
  abort.abort(new Error('Native run stopped'));
  await session?.close();
  const {settled}=stop.snapshot;
  await settled?.catch(()=>{});
 },
 start(claim){
  const claimedAt=Date.now();
  // The claim's trace of its run (loop-trace.ts), ended with the claim: a chat span per turn (its CLI's requests are its
  // own: the turn's usage) and an execute_tool span per call its CLI reports.
  let trace:RunTrace|undefined;let traceOpened=false;
  const work=async()=>{
   const journal=deps.journal(claim);const ctx=withAbortSignal(deps.signal,BACKGROUND_CONTEXT);let rooted=false;
   let sequence=Promise.resolve();
   const append=(kind:string,data:unknown,patch?:RunPatch,also?:readonly AlsoRow[],take?:number)=>{
    const write=async()=>{
     const writes:StorageWrite[]=[];
     if(!rooted && !(await journal.conversation(ROOT,ctx)))writes.push({type:'conversation',value:{id:ROOT}} as StorageWrite);
     const id=await journal.mintId();writes.push({type:'entry',value:{id,conversationId:ROOT,kind,data,...((kind===KINDS.message||kind===KINDS.endOfRunTurn) && (data as {role?:string})?.role==='person' ? {model:[{role:'user',content:(data as {text:string}).text,timestamp:Date.now()}]}:{})}} as StorageWrite);
     if(patch||also||take!==undefined)journal.stage({effect:id,...(patch?{run:patch}:{}),...(also?{also}:{}),...(take!==undefined?{take:[{command:take,effect:id}]}:{})});
     const result=await journal.commit([writes],()=>{},ctx);if(result.kind==='refused'&&!result.stored)throw result.refused;rooted=true;
    };
    const written=sequence.then(write);sequence=written;return written;
   };
   const source=await host.store.runs.get(claim.runId);if(!source)throw new Error('Native run no longer exists.');
   const agentId=source.agentId;
   // The run's trace, opened once the job holds its project and its keys are held (a claim that finds the project busy
   // parks and comes back: it has none), or at the end it writes: its agent and its launch's caller, its harness as
   // analytics files it (its runtime), and the model its target asks its CLI for.
   const openTrace=async()=>{
    if(traceOpened)return;traceOpened=true;
    trace=await claimTrace(host,claimedAt);
    trace?.known({runId:claim.runId,...tracedOwner({agent:await agentOfRun(host.store.agents,agentId),caller:launch.caller},deps.redact),harness:written(launch.native?.runtime??'native',deps.redact),...(launch.native?.model?{model:written(launch.native.model,deps.redact)}:{})});
   };
   const revision=(await host.store.agents.revision(source.revisionId))?.body as {instructions?:string;outputSchema?:unknown;maxToolCalls?:number}|undefined;
   const outputSchema=revision?.outputSchema;
   const savedInstructions=revision?.instructions??'';
   const previous=await journalEntries(journal,ctx);
   if(previous.some(e=>e.kind===KINDS.end))return {state:'ended' as const};
   if(previous.some(e=>e.kind===`${MARK}.sending`)){
    await openTrace();
    await append(KINDS.end,{state:'failed',error:'Native execution was interrupted after dispatch. Its effects are unknown; it was not sent again.'},{state:'failed',outcome:null,summary:'Native execution outcome unknown; inspect the source project.',costUsd:null});
    return {state:'failed' as const,error:{code:'native_outcome_unknown',message:'Native execution interrupted after dispatch; no automatic replay.'}};
   }
   let unlock:(()=>Promise<void>)|undefined;
   let reflect=false;let automaticLearningUnavailable=false;let nativeSessionId:string|undefined;let turn=0;let partialText='';let pendingUsage:NativeUsage|undefined;
   const liveTools=new Map<string,{callId:string;name:string;args?:unknown}>();
   const live=()=>deps.live?.(()=>({tools:[...liveTools.values()],...(partialText?{partial:{text:partialText}}:{})}));
   let openedSecrets:readonly string[]=[];
   const redact=(text:string)=>held(text);
   const redactData=(value:unknown)=>cutStrings(redactedOutput(value,[...new Set([...(held.heldValues?.()??[]),...openedSecrets])]),redact);
   const onEvent=async(event:NativeEvent)=>{
    if(event.type==='session'){nativeSessionId=event.sessionId;await append(`${MARK}.session`,{session_id:event.sessionId});}
    else if(event.type==='text'){partialText+=event.text;live();}
    else if(event.type==='usage'){pendingUsage=event.usage;}
    else if(event.type==='tool'){
     if(event.status==='started')trace?.event({type:'tool_start',callId:event.id,shownId:written(event.id,redact),name:written(event.name,redact)});
     else trace?.event({type:'tool_end',callId:event.id,isError:event.status==='failed'});
     if(event.status==='started')liveTools.set(event.id,{callId:event.id,name:event.name,args:event.input});else liveTools.delete(event.id);live();
     if(event.status==='started')await append(KINDS.callStart,{callId:event.id,tool:event.name,input:redactData(event.input??{}),replaySafe:false,cwd:launch.native?.project});
     else await append(KINDS.callEnd,{callId:event.id,tool:event.name,status:event.status==='completed'?'done':'failed',output:redactData(event.output??'')});
    }else if(event.type==='approval'){
     await append(`${MARK}.approval`,{id:event.id,tool:event.tool,status:'unavailable',message:'This native tool needs interactive permission. Run it in your native CLI; AgentRun did not approve it.'});
    }
   };
   const recordResult=async(result:NativeResult,label:'task'|'reflection')=>{
    const usage=result.usage;
    const input=nativeInput(usage,launch.native?.runtime);
    await append('runner.turn',{turn,usd:usage.cost_usd,usage:{...(input===null?{}:{input}),...(usage.output_tokens===null?{}:{output:usage.output_tokens}),...(usage.cache_read_tokens===null?{}:{cacheRead:usage.cache_read_tokens}),...(usage.cache_write_tokens===null?{}:{cacheWrite:usage.cache_write_tokens})},aggregate:true});
    await append(`${MARK}.usage`,{phase:label,session_id:result.sessionId,model:result.model??null,usage});
   };
   const send=async(prompt:string,label:'task'|'reflection',timeoutMs=180_000)=>{
    turn++;partialText='';pendingUsage=undefined;live();await append('runner.request',{turn,model:launch.native?.model??launch.native?.runtime,aggregate:true});await deps.flush();
    // The turn's chat span, ended with the usage its CLI reports for the whole turn (a turn cut before any: interrupted).
    const chat=trace?.request(undefined);
    let result:NativeResult;
    try{result=await session!.send(prompt,{signal,reflection:label==='reflection',timeoutMs});}
    catch(error){
     // A turn that did not answer: stopped, its claim's abort; else failed after it began (the kernel's error_after).
     // (Set by the CLI's events, which TypeScript does not see: read as what it may be.)
     const reported=pendingUsage as NativeUsage|undefined;
     chat?.(reported?tracedUsage(reported,launch.native?.runtime):NO_USAGE,signal.aborted?{end:'stopped',streamedTokens:reported?.output_tokens??0}:{end:'lost',label:'error_after',began:true});
     trace?.event({type:'turn_end',status:signal.aborted?'interrupted':'failed'});
     if(pendingUsage)await recordResult({sessionId:nativeSessionId??'',answer:'',usage:pendingUsage},label);throw error;
    }
    chat?.(tracedUsage(result.usage,launch.native?.runtime),{end:'answered',usd:result.usage.cost_usd},result.model?written(result.model,redact):undefined);
    trace?.event({type:'turn_end',status:'completed'});
    await sequence;
    if(nativeSessionId&&result.sessionId!==nativeSessionId)throw new Error('Native session identity changed during the run.');
    nativeSessionId=result.sessionId;await recordResult(result,label);partialText='';live();return result;
   };
   let also:readonly AlsoRow[]|undefined;
   const interrupted=()=>deps.signal.aborted||stop.snapshot.reason?.kind==='claim-lost'||stop.snapshot.reason?.kind==='shutdown';
   let endPatch:Pick<RunPatch,'costUsd'|'metrics'>|undefined;
   const readEndPatch=async(model:string,runtime?:string,usage?:NativeUsage)=>{
    if(endPatch!==undefined)return endPatch;
    const bound=host.endPatchTimer??REAL_TIMER;let timer:unknown;
    const late=new Promise<typeof END_PATCH_UNKNOWN>(resolve=>{timer=bound.setTimeout(()=>resolve(END_PATCH_UNKNOWN),END_PATCH_MS);});
    try{
     // Only reads race the deadline. A late result never writes a patch or changes the chosen end.
     const read=async()=>{
      const entries=await journalEntries(journal,ctx);const spend=bookedSpend(entries as never,'model');
      // Its path by the one writer every harness's end calls: a native task never calls a learned workflow, so `agent`.
      const path=await runPathMetricsOverStore(host.store,claim.runId,launch,{redact});
      return {costUsd:spend.usd,metrics:{...nativeMetrics(entries,spend,model,turn,path,runtime),native_session_id:nativeSessionId,...(usage?{native_usage:usage}:{})}};
     };
     endPatch=await Promise.race([read(),late]);
    }catch{endPatch=END_PATCH_UNKNOWN;}finally{bound.clearTimeout(timer);}
    return endPatch;
   };
   try{
    // Older queued revisions may predate the API guard. Never silently run past their pinned limit.
    if((revision?.maxToolCalls??0)>0)throw new Error(NATIVE_TOOL_BUDGET_UNSUPPORTED);
    if(nativeModelOverrides(revision).length)throw new Error(NATIVE_MODEL_SETTINGS_UNSUPPORTED);
    if(nativeExecutionOverrides(revision).length)throw new Error(NATIVE_EXECUTION_SETTINGS_UNSUPPORTED);
    // Recheck current binding to make disconnect win over queued starts and to reject another machine's claims.
    const current=await host.store.agents.revision((await host.store.agents.get(agentId))?.currentRevision??'');
    const binding=nativeOf(current?.body);if(!binding)throw new Error('The native binding was removed.');
    // A local connection runs its CLI here as the server's user: only on a runner that can show its server serves no one
    // else (the shared rule on its server's facts; told nothing, it is apart and refuses), whatever the run's start
    // checked. Before the CLI is launched or a session opened.
    if (!binding.remote && strictProcesses(host.env)) throw new Error(CLI_UNCONFINED);
    const servesOthers=binding.remote?undefined:await servesOthersRefusal(host.serverFacts,host.env??process.env);
    if(servesOthers!==undefined)throw new Error(nativeLocalServesOthers(servesOthers));
    const broker=binding.remote?new RemoteConnectors(host.store):undefined;
    const prepared=broker?checkedPrepared(binding,await broker.request(binding,'prepare',{}, {signal,timeoutMs:30_000})):undefined;
    const target=prepared?.target??await launchNative(binding);
    if(target.state!=='ready'||!target.capabilities.launch)throw new Error(target.issues.join(' ')||'The remote native sign-in is not ready.');
    unlock=await lockProject(host.data,target,claim.runId);
    signal.throwIfAborted();
    const refuse=runnerSecrets(process.env,await storeSecrets(host.store,host.sealKey,host.data));
    openedSecrets=refuse;held.hold(refuse);
    await openTrace();
    const instructions=withSavedNativeInstructions(prepared?.instructions??await snapshotNativeInstructions(target,secretRedactor(refuse)),savedInstructions,redact);
    await append(`${MARK}.instructions`,instructions);
    // Preparation can withdraw learning after this launch was queued. The final
    // saved-policy snapshot can also newly exceed the evidence limit. Keep task
    // context/use intact, but refuse the reflection before it reaches the source.
    if(launch.learning&&!launch.learning.use&&(instructions.incomplete||instructions.truncated||!target.capabilities.learning)){
     automaticLearningUnavailable=true;
     const why=instructions.incomplete||(instructions.truncated?'the combined source and saved policy exceeds the grading evidence limit.':'the prepared source does not support learning.');
     const detail=redact(`Self-improvement skipped: ${why} A new run must capture complete policy evidence before automatic learning.`);
     // An unasked drop settles both learning views atomically with the task end;
     // it queues no learning run and keeps an unavailable run from staying seeded.
     also=[{table:'learning_proposals',row:{turn:null,proposal:{state:'dropped',reason:'checker',detail}}}];
     await append(HOST_PHASE,{summary:detail});
    }
    // A reclaimed claim before the durable dispatch marker can safely replace only its own additive files.
    await rm(join(host.data,'native-context',claim.runId),{recursive:true,force:true});
    // What the agent learned reaches a native run as its # Learned section alone (its corrections): read only, nothing
    // in the source project is laid or replaced. Put to the launch hook's host first (runner/learning-served.ts): withheld,
    // the run is given none, and its learningLaid entry says so.
    const served=launch.learning?.section?await servedLearning(servedCheckOf(host.store.settings,host.data),{agentId,runId:claim.runId,labels:source.labels},{section:launch.learning.section,workflows:[],choice:{reason:'none_laid'}},launch):undefined;
    const learned={text:served?served.section:launch.learning?.section};
    await append(`${MARK}.configuration`,{...target,learning_revision:launch.learning?.seed??null});
    if(launch.learning)await append(KINDS.learningLaid,{workflows:[],...(served?.withheld.length?{withheld:served.withheld.map(({item,why})=>({item,why}))}:{})});
    const content=inputMessage(launch.input, launch.inputOrigin);
    await append(KINDS.message,{role:'person',text:content,at:Date.now(),...(launch.inputOrigin?{origin:launch.inputOrigin}:{})});
    await append(`${MARK}.sending`,{phase:'task'});await deps.flush();
    const context=[launch.operatorSystem,savedInstructions,learned.text,outputContract(outputSchema)].filter(Boolean).join('\n\n');
    session=broker?await openRemoteSession(broker,target,{context:context||undefined,runId:claim.runId,signal,onEvent}):await openNativeSession({target,context:context||undefined,signal,onEvent,env:nativeEnvironment()});
    const task=async(prompt:string)=>{
     const result=await send(prompt,'task');
     await append(KINDS.message,{role:'model',text:redact(result.answer),at:Date.now()});
     if(result.permission_denials?.length)throw new Error(`Native permission required: ${result.permission_denials.join(', ')}. This connection cannot answer interactive approvals.`);
     return result;
    };
    // An answer of nothing, to the task or to its output retry, is asked once per run, in the same session, to go on
    // (adapter-loop.ts sendContinue's rule): the turn is over, so what it did is in the session it is read with. An answer
    // of nothing after that fails the run with no answer (cause no_answer), never completed, and is never asked for its json.
    let wentOn=false;
    const answered=async(prompt:string)=>{
     const said=await task(prompt);
     if(said.answer.trim())return said;
     if(wentOn)throw new NoAnswer();
     wentOn=true;
     await append(KINDS.message,{role:'person',text:CONTINUE_WORDS,at:Date.now(),origin:{kind:'server',reason:'continue'}});
     const next=await task(CONTINUE_WORDS);
     if(!next.answer.trim())throw new NoAnswer();
     return next;
    };
    let result=await answered(content);
    const miss=outputSchema===undefined?undefined:outputMiss(result.answer,outputSchema);
    if(miss){
     const retry=outputRetryWords(redact(miss));
     await append(KINDS.message,{role:'person',text:retry,at:Date.now(),origin:{kind:'server',reason:'output_retry'}});
     result=await answered(retry);
    }
    const end=automaticLearningUnavailable?undefined:learningEndOfRun(launch,{store:host.store,data:host.data,env:process.env,stored:()=>storeSecrets(host.store,host.sealKey,host.data)});
    if(end){reflect=true;also=(await end({runId:claim.runId,agentId,claim,outcome:'completed',signal,ask:async(prompt,opts)=>{
     const requestId=reflectRequestId(claim.runId,opts.again);await append(KINDS.endOfRunTurn,{role:'person',text:prompt,requestId});
     try{const answer=await send(prompt,'reflection',opts.deadlineMs);await append(KINDS.endOfRunTurn,{role:'model',text:redact(answer.answer),requestId});return {ended:true,answer:answer.answer};}
     catch(error){return signal.aborted?{timedOut:true}:{failed:{code:'native_reflect_failed',message:redact(String(error))}};}
    }}))?.also;}
    signal.throwIfAborted();
    const patch=await readEndPatch(result.model??target.model??target.runtime,target.runtime,result.usage);
    signal.throwIfAborted();
    await append(KINDS.end,{state:'ended',answer:redact(result.answer)},{state:'ended',outcome:'completed',...patch},also);
    return {state:'ended' as const};
   }catch(error){
    if(interrupted())return {state:'interrupted' as const};
    const message=redact(error instanceof Error?error.message:String(error));
    const partial=await readEndPatch(launch.native?.model??launch.native?.runtime??'native',launch.native?.runtime);
    if(interrupted())return {state:'interrupted' as const};
    if(stop.snapshot.reason?.kind==='command'){
     await openTrace();
     const {reason:stopped}=stop.snapshot;
     const stoppedEnd=stopEnd(stopped.cancel);
     await append(KINDS.end,stoppedEnd,{...stoppedEnd,...partial},undefined,stopped.commandId);return {state:'stopped' as const};
    }
    // A waiting run may receive its cancel before the source owner releases the lock. Its stop is final even while
    // the project is busy; parking it again would keep the optimistic cancelled view unsettled indefinitely.
    if(error instanceof NativeProjectBusy){await append(`${MARK}.waiting`,{project:launch.native?.project},{state:'parked',summary:'Waiting for the other native job in this source project.'});return {state:'parked' as const,wakeAt:Date.now()+1000};}
    await openTrace();
    const hook=automaticLearningUnavailable?undefined:learningEndOfRun(launch,{store:host.store,data:host.data});
    if(hook&&!also)also=(await hook({runId:claim.runId,agentId,claim,outcome:'failed',cut:reflect?'stopped-looking':'faulted',signal,ask:async()=>({failed:{code:'native_failed',message}})}))?.also;
    const cause=error instanceof NoAnswer?{cause:'no_answer' as const}:{};
    await append(KINDS.end,{state:'failed',error:message,...cause},{state:'failed',outcome:null,summary:message,...partial},also);
    return {state:'failed' as const,error:{code:'native_failed',message,...cause}};
   }finally{await session?.close();await unlock?.();await rm(join(host.data,'native-context',claim.runId),{recursive:true,force:true});}
  };
  const run=endingTrace(()=>trace,work());stop.move({type:'attach',settled:run});return run;
 }
 };
 };
}

// Codex's input counter includes both cache components; Claude already reports uncached input.
/** A turn's usage as its chat span reads it (ModelUsage): its input as the run's books count it (nativeInput), a count its
 *  CLI did not report none (NaN: the span then has no counts), its cost as reported. */
/** A turn that ended before its CLI reported any usage: no counts. */
const NO_USAGE:ModelUsage={input:Number.NaN,output:Number.NaN,usd:null};

function tracedUsage(usage:NativeUsage,runtime?:string):ModelUsage{
 return {input:nativeInput(usage,runtime)??Number.NaN,output:usage.output_tokens??Number.NaN,...(usage.cache_read_tokens===null?{}:{cacheRead:usage.cache_read_tokens}),...(usage.cache_write_tokens===null?{}:{cacheWrite:usage.cache_write_tokens}),usd:usage.cost_usd};
}

function nativeInput(usage:NativeUsage,runtime?:string):number|null{
 if(runtime!=='codex')return usage.input_tokens;
 return usage.input_tokens===null||usage.cache_read_tokens===null||usage.cache_write_tokens===null?null:Math.max(0,usage.input_tokens-usage.cache_read_tokens-usage.cache_write_tokens);
}

function nativeMetrics(entries:readonly {kind:string;data?:unknown}[],spend:ReturnType<typeof bookedSpend>,model:string,turns:number,path:Awaited<ReturnType<typeof runPathMetricsOverStore>>,runtime?:string){
 const counted=cliRunMetrics(entries as never,spend,{model});
 const usage=entries.filter(e=>e.kind===`${MARK}.usage`).map(e=>(e.data as {usage:NativeUsage}).usage);
 const count=(native:keyof NativeUsage,key:'input'|'output'|'cacheRead'|'cacheWrite')=>usage.length<turns||usage.some(u=>u[native]===null)?null:counted[key];
 return {...counted,...path,input:usage.some(u=>nativeInput(u,runtime)===null)?null:count('input_tokens','input'),output:count('output_tokens','output'),cacheRead:count('cache_read_tokens','cacheRead'),cacheWrite:count('cache_write_tokens','cacheWrite'),requests:null,unmetered:null,models:{},native_model_requests:null,native_turns:turns};
}

