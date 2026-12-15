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
 for (const changes of [{user:"root"},{cpus:4},{image:"custom"},{network:"open"},{mount:{kind:"sync"}},{browser:{}},{owner:{agent:"agent"}}]) {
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
   labels:{"agentrun.ai/owner":"test-owner"},annotations:{"agentrun.ai/labels":JSON.stringify({"agentrun.computer":"example"})}},
  status:{...ready,sandbox:{name:"box"}},
  spec:{warmPoolRef:{name:"sandbox"},lifecycle:{shutdownTime:new Date(Date.now()+120000).toISOString()}},
 };
 const box = {metadata:{name:"box",uid:"two",ownerReferences:controller("one"),annotations:{"agents.x-k8s.io/pod-name":"pod"}},status:ready};
 const pod = {
  metadata:{name:"pod",uid:"three",ownerReferences:controller("two"),annotations:{"agentrun.ai/network":"none"}},
  spec:{runtimeClassName:"gvisor",nodeSelector:{"network.example.org/ready":"true"},securityContext:{runAsUser:1000},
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
 for (const changes of [{nodeSelector:{}},{nodeSelector:{"network.example.org/ready":"false"}},
  {hostNetwork:true},{hostIPC:true},{hostPID:true},{volumes:[{}]},{initContainers:[{}]},{ephemeralContainers:[{}]}]) {
  const result=await attach(changes);
  assert.equal(result.ok,false,JSON.stringify(changes));
  assert.match(result.error.message,/isolation or image drift/);
 }
});
