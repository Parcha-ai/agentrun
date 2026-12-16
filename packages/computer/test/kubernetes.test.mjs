import test from "node:test";
import assert from "node:assert/strict";
import { providerFor } from "../dist/providers.js";
const env = {
 AGENTRUN_KUBERNETES_SERVER: "https://cluster.example.test",
 AGENTRUN_KUBERNETES_NETWORK_SELECTOR: "network.example.org/ready=true",
 AGENTRUN_KUBERNETES_OWNER: "test-owner",
 AGENTRUN_KUBERNETES_NAMESPACE: "computers",
 AGENTRUN_KUBERNETES_IMAGE: "example.test/computer@sha256:" + "a".repeat(64),
 AGENTRUN_KUBERNETES_ALLOWED_POOL: "sandbox",
};
const spec = { image: "default", network: "none", lifetimeMs: 120000 };
test("workspace settings cannot choose another pool or a floating image", async () => {
 await assert.rejects(providerFor("kubernetes", {pool:"other",env}), /trusted/);
 for (const selector of [undefined, "ready", "network.example.org/ready=", "a/b=true=false"])
  await assert.rejects(providerFor("kubernetes", {pool:"sandbox",env:{...env,AGENTRUN_KUBERNETES_NETWORK_SELECTOR:selector}}), /readiness selector/);
 await assert.rejects(providerFor("kubernetes", {pool:"sandbox",env:{...env,AGENTRUN_KUBERNETES_IMAGE:"latest"}}), /SHA-256/);
});
test("unsupported computer requests fail before allocation and sync requires a claim epoch", async () => {
 const provider = await providerFor("kubernetes", {pool:"sandbox",env});
 assert.deepEqual(provider.check(spec), []);
 for (const changes of [{user:"root"},{cpus:4},{image:"custom"},{network:"open"},{mount:{kind:"sync"}},{browser:{}},{owner:{agent:"agent"}},{labels:{"agentrun.computer.name":"other"}}]) {
  const result = await provider.create({...spec,...changes},{requestId:"no-allocation"});
  assert.equal(result.ok,false);
  assert.equal(result.error.code,"refused");
 }
});

test("attach rechecks the admitted pod on each reconnect, even with an unchanged claim UID", async (t) => {
 const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
 const { tmpdir } = await import("node:os");
 const { join } = await import("node:path");
 const dir = mkdtempSync(join(tmpdir(), "computer-api-"));
 const prior = process.env.PATH;
 t.after(() => {
  process.env.PATH = prior;
  rmSync(dir, {recursive: true, force: true});
 });
 // Only the external kubectl transport is scripted. No cluster config or network is used.
 const fixture = join(dir, "inventory.json");
 writeFileSync(join(dir, "kubectl"), `#!${process.execPath}
const rows = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(fixture)}, "utf8"));
const i = process.argv.indexOf("get");
if (i < 0 || !Object.hasOwn(rows,process.argv[i+2])) process.exit(1);
console.log(JSON.stringify(rows[process.argv[i+2]]));
`, {mode:0o700});
 process.env.PATH = dir;
 const ready = {conditions: [{type:"Ready",status:"True"}]};
 const controller = uid => [{uid,controller:true}];
 const image = env.AGENTRUN_KUBERNETES_IMAGE;
 const claim = {
  metadata: {name:"claim",uid:"one",creationTimestamp:new Date().toISOString(),
   labels:{"agentrun.ai/owner":"test-owner"},annotations:{"agentrun.ai/labels":JSON.stringify({"agentrun.computer":"computer-0123456789ab"})}},
  status:{...ready,sandbox:{name:"box"}},
  spec:{warmPoolRef:{name:"sandbox"},lifecycle:{shutdownTime:new Date(Date.now()+120000).toISOString()}},
 };
 const box = {metadata:{name:"box",uid:"two",ownerReferences:controller("one"),annotations:{"agents.x-k8s.io/pod-name":"pod"}},status:ready};
 const pod = {
  metadata:{name:"pod",uid:"three",ownerReferences:controller("two"),annotations:{"agentrun.ai/network":"none"}},
  spec:{runtimeClassName:"gvisor",nodeSelector:{"network.example.org/ready":"true"},securityContext:{runAsUser:1000,runAsGroup:1000},
   automountServiceAccountToken:false,containers:[{image,securityContext:{allowPrivilegeEscalation:false},
   resources:{limits:{cpu:"2",memory:"4Gi","ephemeral-storage":"10Gi"}}}]},
  status:{...ready,containerStatuses:[{imageID:image}]},
 };
 const provider = await providerFor("kubernetes",{pool:"sandbox",env});
 async function attach(changes) {
  writeFileSync(fixture,JSON.stringify({claim,box,pod:{...pod,spec:{...pod.spec,...changes}}}));
  return provider.attach({id:"claim.one"});
 }
 const initial = await attach({});
 assert.equal(initial.ok,true,JSON.stringify(initial));
 assert.equal(initial.value.spec.user, "1000:1000");
 assert.deepEqual(provider.check({...spec,user:initial.value.spec.user}), []);
 const shorter = await provider.extend(initial.value, 1000);
 assert.equal(shorter.error.code,"refused");
 const staleName = await provider.release({...initial.value,name:"another"}, "delete");
 assert.equal(staleName.error.code,"not_found");
 const wrongNetwork = await provider.network(initial.value, "open");
 assert.equal(wrongNetwork.error.code,"refused");
 const stale = await provider.connect({...initial.value,id:"claim.prior"});
 assert.equal(stale.error.code,"gone");
 for (const changes of [{securityContext:{runAsUser:1000,runAsGroup:2000}},
  {containers:[{...pod.spec.containers[0],securityContext:{allowPrivilegeEscalation:false,runAsGroup:0}}]},
  {nodeSelector:{}},{nodeSelector:{"network.example.org/ready":"false"}},
  {hostNetwork:true},{hostIPC:true},{hostPID:true},{volumes:[{}]},{initContainers:[{}]},{ephemeralContainers:[{}]}]) {
  const result=await attach(changes);
  assert.equal(result.ok,false,JSON.stringify(changes));
  assert.match(result.error.message,/isolation or image drift/);
 }
});

test("a conformance sweep sees orphaned claims but only deletes the new claim of its own run", async (t) => {
 const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import("node:fs");
 const { tmpdir } = await import("node:os");
 const { join } = await import("node:path");
 const { sweepMachines } = await import("../dist/conformance/sweep.js");
 const { createHost, sweepScope } = await import("../dist/conformance/kubernetes.js");
 const dir=mkdtempSync(join(tmpdir(), "computer-sweep-"));
 const prior=process.env.PATH;
 t.after(()=>{process.env.PATH=prior;rmSync(dir,{recursive:true,force:true});});
 const file=join(dir,"claims.json");
 const run="123456abcdef";
 const row=(name, owner="test-owner", testRun=run)=>({
  metadata:{name,uid:name+"-uid",creationTimestamp:new Date().toISOString(),
   labels:{"agentrun.ai/owner":owner},annotations:{"agentrun.ai/labels":JSON.stringify({
    "agentrun.computer":"1","agentrun.computer.name":name,"agentrun.conformance":testRun
   })}},
  spec:{warmPoolRef:{name:"sandbox"},lifecycle:{shutdownTime:new Date(Date.now()+60000).toISOString()}},
 });
 const legacy=row("legacy");
 legacy.metadata.annotations["agentrun.ai/labels"]=JSON.stringify({"agentrun.computer":"computer-0123456789ab","agentrun.conformance":run});
 writeFileSync(file,JSON.stringify([row("before"),row("ours"),row("another","other"),row("parallel","test-owner","abcdef123456"),legacy]));
 writeFileSync(join(dir,"kubectl"),`#!${process.execPath}
const fs = require("node:fs"), file=${JSON.stringify(file)};
const rows=JSON.parse(fs.readFileSync(file,"utf8"));
const verb=process.argv[6], name=process.argv[8].split("/").at(-1);
if (verb==="get") {
 if (name==="-l") console.log(JSON.stringify({items:rows}));
 else if (rows.some(r=>r.metadata.name===name)) console.log(JSON.stringify(rows.find(r=>r.metadata.name===name)));
} else if (verb==="delete") {
 const {uid}=JSON.parse(fs.readFileSync(0,"utf8")).preconditions;
 if (uid!==name+"-uid") process.exit(1);
 fs.writeFileSync(file,JSON.stringify(rows.filter(r=>r.metadata.uid!==uid)));
} else process.exit(1);
`,{mode:0o700});
 process.env.PATH=dir;
 const settings=Object.fromEntries(Object.entries(env).map(([k,v])=>[k.replace("AGENTRUN_KUBERNETES_","COMPUTER_KUBERNETES_"),v]));
 settings.COMPUTER_KUBERNETES_POOL="sandbox";
 settings.AGENTRUN_COMPUTER_LIVE_KUBERNETES="1";
 const scope=sweepScope({env:settings});
 assert.notEqual(scope,sweepScope({env:{...settings,COMPUTER_KUBERNETES_OWNER:"other"}}));
 const host=createHost({env:settings});
 const result=await sweepMachines(host,{run,before:new Set(["before.before-uid"]),waitMs:5000,pollMs:5});
 assert.deepEqual(result,{ok:true,value:{swept:2,gone:2,stillThere:[],leftAlone:1}});
 assert.deepEqual(JSON.parse(readFileSync(file,"utf8")).map(r=>r.metadata.name),["before","another","parallel"]);
});

test("the native version drift case uses a mismatched client on the same gated pool", async () => {
 const { conformance } = await import("../dist/kubernetes.js");
 const { createProvider, createDriftedProvider } = await conformance();
 const settings = Object.fromEntries(Object.entries(env).map(([k,v]) => [k.replace("AGENTRUN_KUBERNETES_", "COMPUTER_KUBERNETES_"), v]));
 settings.COMPUTER_KUBERNETES_POOL = "sandbox";
 await assert.rejects(async () => createDriftedProvider({env: settings}), /AGENTRUN_COMPUTER_LIVE_KUBERNETES=1/);
 settings.AGENTRUN_COMPUTER_LIVE_KUBERNETES = "1";
 const normal = await createProvider({env: settings});
 const drifted = await createDriftedProvider({env: settings});
 assert.notEqual(drifted.version, normal.version);
 assert.deepEqual(drifted.capabilities(), normal.capabilities());
 assert.equal((await createProvider({env: settings})).version, normal.version);
 await assert.rejects(async () => createDriftedProvider({env: {...settings, COMPUTER_KUBERNETES_IMAGE:"latest"}}), /SHA-256/);
});

test("a lost create reply pins the first recovered UID and never adopts a replacement", async (t) => {
 const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import("node:fs");
 const { tmpdir } = await import("node:os");
 const { join } = await import("node:path");
 const { KubernetesHost } = await import("../dist/kubernetes-host.js");
 const dir = mkdtempSync(join(tmpdir(), "computer-replace-"));
 const prior = process.env.PATH;
 t.after(() => {
  process.env.PATH = prior;
  rmSync(dir, {recursive:true,force:true});
 });
 const file = join(dir, "claim.json");
 writeFileSync(join(dir,"kubectl"),`#!${process.execPath}
const fs = require("node:fs"), file = ${JSON.stringify(file)};
if (process.argv.includes("create")) {
 const claim = JSON.parse(fs.readFileSync(0,"utf8"));
 claim.metadata.uid = "original";
 fs.writeFileSync(file, JSON.stringify(claim), {flag:"wx"});
 process.exit(1);
}
const claim = JSON.parse(fs.readFileSync(file,"utf8"));
fs.writeFileSync(1,JSON.stringify(claim));
claim.metadata.uid = "replacement";
fs.writeFileSync(file, JSON.stringify(claim));
`,{mode:0o700});
 process.env.PATH = dir;
 const host = new KubernetesHost({pool:"sandbox",env});
 const request = {...spec,name:"example",labels:{},backstopAt:new Date(Date.now()+120000)};
 await assert.rejects(host.create(request,{timeoutMs:3000}), /replaced during acquisition/);
 assert.equal(JSON.parse(readFileSync(file,"utf8")).metadata.uid, "replacement");
});
