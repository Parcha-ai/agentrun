import fs, { mkdtemp, mkdir, writeFile, symlink, chmod, rm, readFile, realpath } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { after, before, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
export async function nativeFixture(t,{parentInstructions=false}={}) {
 const scratch=await mkdtemp(join(tmpdir(),'agentrun-native-'));
 t.after(()=>rm(scratch,{recursive:true,force:true}));
 const root=parentInstructions?join(scratch,'fixture'):scratch;
 if(parentInstructions)await Promise.all([
  mkdir(root),
  writeFile(join(scratch,'CLAUDE.md'),'Outer fixture policy.\n'),
  writeFile(join(scratch,'AGENTS.md'),'Outer fixture instructions.\n'),
 ]);
 const home=join(root,'home'),project=join(root,'project'),bin=join(root,'bin'),log=join(root,'calls.jsonl');
 await Promise.all([mkdir(home),mkdir(project),mkdir(bin)]);
 const fixture=fileURLToPath(new URL('./cli.mjs',import.meta.url));
 await chmod(fixture,0o755);
 await Promise.all(['claude','codex'].map(name=>symlink(fixture,join(bin,name))));
 const env={...process.env,HOME:home,CODEX_HOME:join(home,'.codex'),CLAUDE_CONFIG_DIR:join(home,'.claude'),PATH:bin+':'+dirname(process.execPath)+':'+process.env.PATH,NATIVE_TEST_LOG:log};
 const put=async(path,content)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,content);};
 const calls=async()=>{try{return (await readFile(log,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
 return {root,home,project,env,put,calls};
}

const instructionNames = [
 'CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md',
 'AGENTS.md', 'AGENTS.override.md', '.claude/AGENTS.md',
];

/** Ignore instruction files above the fixture while preserving discovery inside it. */
export function isolatedNativeFixtures() {
 const outside = new Set();
 let reads;
 before(() => {
  reads = ['readFile', 'lstat'].map(method => {
   const read = fs[method];
   return mock.method(fs, method, async (path, ...args) => {
    for (const paths of outside) {
     if (paths.has(path)) throw Object.assign(new Error('Instruction file outside fixture'), {code:'ENOENT'});
    }
    return read(path, ...args);
   });
  });
  syncBuiltinESMExports();
 });
 after(() => {
  for (const read of reads) read.mock.restore();
  syncBuiltinESMExports();
 });

 return async (t, options) => {
  const fixture = await nativeFixture(t, options);
  const paths = new Set();
  for (let parent = dirname(await realpath(fixture.root)); ; parent = dirname(parent)) {
   for (const name of instructionNames) paths.add(join(parent, name));
   if (parent === dirname(parent)) break;
  }
  outside.add(paths);
  t.after(() => outside.delete(paths));
  return fixture;
 };
}
