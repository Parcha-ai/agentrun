// A local CLI (Claude Code, Codex) on the source machine runs with nativeEnvironment(): the person's environment, never
// the secrets serve's launcher holds for AgentRun's own tools, computers and other providers. Its own sign-in keys alone
// are handed back. In a process of its own, as serve is started, with fake values: the launcher's names set where serve
// starts (held at load by secrets.ts), and one set after load.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const canary = (n) => `not-a-secret-canary-${n}`;
const PROBE = `
const { nativeEnvironment } = await import(${JSON.stringify(new URL('../dist/native/environment.js', import.meta.url).href)});
process.env.MONID_API_KEY = ${JSON.stringify(canary(5))};
const env = nativeEnvironment();
console.log(JSON.stringify(Object.fromEntries(Object.entries(env).filter(([, value]) => String(value).startsWith('not-a-secret-canary-')))));
`;

test('a local CLI runs with no secret the launcher holds but its own sign-in keys, and with no AgentRun setting', () => {
  const given = {
    PARALLEL_API_KEY: canary(1), COMPOSIO_API_KEY: canary(2), OPENROUTER_API_KEY: canary(3), AWS_SECRET_ACCESS_KEY: canary(4),
    ANTHROPIC_API_KEY: canary(6), OPENAI_API_KEY: canary(7), ANTHROPIC_AUTH_TOKEN: canary(8),
    AGENTRUN_PUBLIC_URL: canary(9), PERSON_OWN_SETTING: canary(10),
  };
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...given }, encoding: 'utf8' });
  const seen = JSON.parse(out.trim().split('\n').at(-1));
  assert.deepEqual(seen, { ANTHROPIC_API_KEY: canary(6), OPENAI_API_KEY: canary(7), ANTHROPIC_AUTH_TOKEN: canary(8), PERSON_OWN_SETTING: canary(10) },
    'the local CLI\'s environment holds exactly its own sign-in keys and the person\'s own settings');
});
