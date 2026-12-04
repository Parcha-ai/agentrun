import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readFile,writeFile,access} from 'node:fs/promises';
import {nativeFixture} from './native-fixtures/setup.mjs';
import {claudeSession,codexSession,sessionId} from './fixtures/import-sessions.mjs';

function bridge(t, env, idleTimeoutMs, pauseOpen=false, preload=[]) {
 const url=new URL('../dist/native/remote-worker-bridge.js',import.meta.url);
 const args=idleTimeoutMs===undefined?[fileURLToPath(url)]:['--input-type=module','--eval',`const {runRemoteWorkerBridge}=await import(${JSON.stringify(url.href)});await runRemoteWorkerBridge({idleTimeoutMs:${idleTimeoutMs}});`];
 const child=spawn(process.execPath,pauseOpen?['--experimental-test-module-mocks',fileURLToPath(new URL('./fixtures/remote-open-paused.mjs',import.meta.url))]:[...preload,...args],{env,stdio:['pipe','pipe','pipe']});
 const waiting=new Map(),events=[];let next=0,diagnostics='';
 child.stderr.on('data',chunk=>diagnostics+=chunk);
 const lines=createInterface({input:child.stdout});
 lines.on('line',line=>{const message=JSON.parse(line);if(message.event){events.push(message);return;}const entry=waiting.get(message.id);if(entry){waiting.delete(message.id);clearTimeout(entry.timer);message.error?entry.reject(new Error(message.error)):entry.resolve(message.result);}});
 child.on('exit',code=>{for(const entry of waiting.values()){clearTimeout(entry.timer);entry.reject(new Error(`Bridge exited ${code}: ${diagnostics}`));}waiting.clear();});
 t.after(async()=>{child.stdin.end();await new Promise(resolve=>{if(child.exitCode!==null)return resolve();const timer=setTimeout(()=>child.kill('SIGTERM'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});});
 return {events,call:(type,body={})=>new Promise((resolve,reject)=>{const id=body.id??`request-${++next}`;const timer=setTimeout(()=>{waiting.delete(id);reject(new Error(`Bridge ${type} timed out: ${diagnostics}`));},10_000);waiting.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({...body,id,type})+'\n');})};
}

for(const runtime of ['claude-code','codex'])test(`remote ${runtime} reuses the native session and keeps learning additive`,async t=>{
 const f=await nativeFixture(t);await f.put(join(f.project,runtime==='codex'?'AGENTS.md':'CLAUDE.md'),'Source project policy remains unchanged.');
 const inputLog=join(f.root,'inputs.jsonl'),remote=bridge(t,{...f.env,NATIVE_TEST_INPUT_LOG:inputLog});
 const discovered=await remote.call('discover',{payload:{project:f.project,runtime}}),target=discovered.targets.find(t=>t.selector.kind==='project');
 const prepared=await remote.call('prepare',{target});
 assert.equal(prepared.target.connected,true);assert.match(prepared.instructions.text,/Source project policy/);
 await remote.call('open',{target,session_key:'task-session',payload:{expected_fingerprint:prepared.target.fingerprint,context:'Use the approved learned preference.'}});
 const first=await remote.call('send',{target,session_key:'task-session',payload:{prompt:'Perform this task.',timeout_ms:3000}});
 const second=await remote.call('send',{target,session_key:'task-session',payload:{prompt:'Reflect on the task.',reflection:true,timeout_ms:3000}});
 assert.equal(first.sessionId,second.sessionId);assert.equal(first.answer,'native answer');
 assert.ok(remote.events.some(e=>e.session_key==='task-session'&&e.event.type==='usage'));
 await assert.rejects(remote.call('close',{target:{...target,project:'/another/source'},session_key:'task-session'}),/different source target/);
 await remote.call('close',{target,session_key:'task-session'});
 await assert.rejects(remote.call('grade',{target,payload:{prompt:'Evaluate this learning evidence.',timeout_ms:3000}}),/Unsupported remote operation/,'no grader turn reaches a source');
 const calls=(await f.calls()).filter(c=>c.args.includes('--print')||c.args.includes('exec'));
 assert.equal(calls.length,2);assert.equal(calls[0].cwd,f.project);assert.equal(calls[1].cwd,f.project);
 assert.equal(await readFile(join(f.project,runtime==='codex'?'AGENTS.md':'CLAUDE.md'),'utf8'),'Source project policy remains unchanged.');
 assert.ok(calls.every(call=>!call.args.some(arg=>/dangerously|full-auto|bypass/.test(arg))));
 const firstText=runtime==='claude-code'?JSON.stringify(calls[0]):JSON.parse((await readFile(inputLog,'utf8')).split('\n')[0]).prompt;
 assert.match(firstText,/approved learned preference/);
});

test('remote cancellation kills the native turn and refuses another turn in the failed session',async t=>{
 const f=await nativeFixture(t),inputLog=join(f.root,'cancel-input.jsonl'),remote=bridge(t,{...f.env,NATIVE_TEST_INPUT_LOG:inputLog});
 const target=(await remote.call('discover',{payload:{project:f.project,runtime:'claude-code'}})).targets[0];
 await remote.call('prepare',{target});await remote.call('open',{target,session_key:'cancelled-session',payload:{expected_fingerprint:target.fingerprint}});
 const sent=remote.call('send',{id:'hanging-turn',target,session_key:'cancelled-session',payload:{prompt:'hang',timeout_ms:5000}});
 const refused=assert.rejects(sent,/cancel|abort/i);
 // This case cancels a running native turn. Cancelling before the process reads its prompt is valid too, but then
 // there may be no child to count: a wall-clock sleep does not establish which boundary the test exercised.
 for(const by=Date.now()+3000;;){
  const inputs=await readFile(inputLog,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
  if(inputs.trim()){assert.equal(JSON.parse(inputs.trim()).prompt,'hang');break;}
  assert.ok(Date.now()<by,'the native turn reads its prompt before cancellation');await new Promise(resolve=>setTimeout(resolve,10));
 }
 await remote.call('cancel',{command_id:'hanging-turn'});await refused;
 await assert.rejects(remote.call('send',{target,session_key:'cancelled-session',payload:{prompt:'retry'}}),/closed|Inspect its recorded outcome/);
 assert.equal((await f.calls()).filter(c=>c.args.includes('--print')).length,1);
 await remote.call('close',{target,session_key:'cancelled-session'});
});

test('remote preparation pins source configuration and rejects changed instructions before dispatch',async t=>{
 const f=await nativeFixture(t),remote=bridge(t,f.env),path=join(f.project,'CLAUDE.md');
 await f.put(path,'Initial policy');const target=(await remote.call('discover',{payload:{project:f.project,runtime:'claude-code'}})).targets[0];
 await remote.call('prepare',{target});await f.put(path,'Changed policy');
 await assert.rejects(remote.call('open',{target,session_key:'changed',payload:{expected_fingerprint:target.fingerprint}}),/configuration changed/);
 assert.equal((await f.calls()).filter(c=>c.args.includes('--print')).length,0);
});

test('a lost remote close cannot hold a source project lock indefinitely',async t=>{
 const f=await nativeFixture(t),remote=bridge(t,f.env,80);
 const target=(await remote.call('discover',{payload:{project:f.project,runtime:'claude-code'}})).targets[0];
 await remote.call('prepare',{target});await remote.call('open',{target,session_key:'abandoned',payload:{expected_fingerprint:target.fingerprint}});
 await new Promise(resolve=>setTimeout(resolve,150));
 await assert.rejects(remote.call('send',{target,session_key:'abandoned',payload:{prompt:'No replay'}}),/session is unavailable/);
 await remote.call('open',{target,session_key:'replacement',payload:{expected_fingerprint:target.fingerprint}});await remote.call('close',{target,session_key:'replacement'});
 assert.equal((await f.calls()).filter(c=>c.args.includes('--print')).length,0);
});


test('a separate verification cannot replace the preparation fingerprint a run reviewed',async t=>{
 const f=await nativeFixture(t),remote=bridge(t,f.env),path=join(f.project,'CLAUDE.md');
 await f.put(path,'Policy A');
 const target=(await remote.call('discover',{payload:{project:f.project,runtime:'claude-code'}})).targets[0];
 const runA=await remote.call('prepare',{target});
 await f.put(path,'Policy B');
 const verified=await remote.call('prepare',{target});
 assert.notEqual(runA.target.fingerprint,verified.target.fingerprint);
 await assert.rejects(remote.call('open',{target,session_key:'run-a',payload:{expected_fingerprint:runA.target.fingerprint}}),/configuration changed/);
 await remote.call('open',{target,session_key:'run-b',payload:{expected_fingerprint:verified.target.fingerprint}});
 await remote.call('close',{target,session_key:'run-b'});
 assert.equal((await f.calls()).filter(c=>c.args.includes('--print')).length,0,'reviewing and opening never dispatch a task');
});

test('cancellation while native open completes closes the late session and releases the source lock',async t=>{
 const f=await nativeFixture(t),remote=bridge(t,{...f.env,NATIVE_BRIDGE_PAUSE_DIR:f.root},undefined,true);
 const target=(await remote.call('discover',{payload:{project:f.project,runtime:'codex'}})).targets[0];
 const prepared=await remote.call('prepare',{target});
 const opening=remote.call('open',{id:'opening',target,session_key:'cancelled-open',payload:{expected_fingerprint:prepared.target.fingerprint}});
 const refused=assert.rejects(opening,/abort|cancel/i);
 for(const by=Date.now()+5000;;){try{await access(join(f.root,'opened'));break;}catch{assert.ok(Date.now()<by,'the real native adapter opened');await new Promise(r=>setTimeout(r,10));}}
 await remote.call('cancel',{command_id:'opening'});
 await writeFile(join(f.root,'release'),'yes');
 await refused;
 assert.equal(await readFile(join(f.root,'closed'),'utf8'),'yes','the late session is closed before cancellation returns');
 await assert.rejects(remote.call('send',{target,session_key:'cancelled-open',payload:{prompt:'No dispatch'}}),/unavailable/);
 await remote.call('open',{target,session_key:'replacement-open',payload:{expected_fingerprint:prepared.target.fingerprint}});
 await remote.call('close',{target,session_key:'replacement-open'});
 assert.equal((await f.calls()).filter(c=>c.args.includes('exec')).length,0,'neither cancelled nor replacement open sends a task');
});

// The history importer brings the server's store, seal key and trigger adapters with it: about 0.8 s of CPU on every start
// of a bridge that most often only discovers, snapshots or runs a session. It is loaded the first time history is asked for.
test('the bridge loads the history importer only when history is asked for',async t=>{
 const f=await nativeFixture(t),loaded=join(f.root,'loaded.log'),preload=join(f.root,'record-loads.mjs');
 const importer=new URL('../dist/import.js',import.meta.url).href;
 await f.put(preload,`import {registerHooks} from 'node:module';import {appendFileSync} from 'node:fs';
registerHooks({load(url,context,nextLoad){if(url===${JSON.stringify(importer)})appendFileSync(${JSON.stringify(loaded)},url+'\\n');return nextLoad(url,context);}});
`);
 claudeSession(f.home,f.project,73,{prompt:'Loaded on demand'});
 const read=async()=>{try{return (await readFile(loaded,'utf8')).trim().split('\n').filter(Boolean);}catch{return [];}};
 const remote=bridge(t,{...f.env,NATIVE_TEST_AUTH:'no'},undefined,false,['--import',preload]);
 const target=(await remote.call('discover',{payload:{project:f.project,runtime:'claude-code'}})).targets.find(item=>item.selector.kind==='project');
 const snapshot=await remote.call('source-snapshot',{target,payload:{authorized_roots:[f.project,f.home]}});
 assert.equal(typeof snapshot.digest,'string');
 assert.deepEqual(await read(),[],'discover and a source snapshot load no importer');
 const preview=await remote.call('history-preview',{target});
 assert.equal(preview.total,1);
 assert.deepEqual(await read(),[importer],'the first history request loads it');
 await remote.call('history-preview',{target});
 assert.deepEqual(await read(),[importer],'once');
});

for(const runtime of ['claude-code','codex'])test(`remote ${runtime} history exports the selected project without authentication or model execution`,async t=>{
 const f=await nativeFixture(t),other=join(f.root,'unselected-project');await f.put(join(other,'README.md'),'Unselected');
 const marker=['fixture','scoped','redact'].join('-'),write=runtime==='claude-code'?claudeSession:codexSession;
 write(f.home,f.project,70,{prompt:`Selected conversation ${marker}`});write(f.home,other,71,{prompt:'Unselected conversation'});
 (runtime==='claude-code'?codexSession:claudeSession)(f.home,f.project,72,{prompt:'Other runtime conversation'});
 const remote=bridge(t,{...f.env,NATIVE_TEST_AUTH:'no'});
 const target=(await remote.call('discover',{payload:{project:f.project,runtime}})).targets.find(item=>item.selector.kind==='project');
 const preview=await remote.call('history-preview',{target});
 assert.equal(preview.total,1);assert.deepEqual(preview.sessions,[]);assert.match(preview.inventory,/^[a-f0-9]{64}$/);
 const page=await remote.call('history-export',{target,payload:{cursor:0,inventory:preview.inventory,redact_values:[marker]}});
 assert.equal(page.inventory,preview.inventory);
 await assert.rejects(remote.call('history-export',{target,payload:{cursor:1}}),/inventory|restart/i);
 await assert.rejects(remote.call('history-export',{target,payload:{cursor:1,inventory:'0'.repeat(64)}}),/inventory|restart/i);
 assert.equal(page.next_cursor,null);assert.equal(page.sessions.length,1);assert.equal(page.sessions[0].id,sessionId(70));
 assert.equal(page.sessions[0].source,runtime);assert.match(JSON.stringify(page),/Selected conversation/);assert.ok(!JSON.stringify(page).includes(marker));
 assert.ok(!JSON.stringify(page).includes('Unselected conversation'));assert.ok(!JSON.stringify(page).includes('Other runtime conversation'));
 assert.ok((await f.calls()).every(call=>!call.args.includes('status')&&!call.args.includes('--print')&&!call.args.includes('exec')));
 await assert.rejects(remote.call('history-preview',{target:{...target,selector:{kind:'profile',name:'not-project'}}}),/select project history/);
});
