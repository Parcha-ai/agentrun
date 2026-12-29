// Compiled by grok-proxy.test.mjs, never run: what grokProxy's options must hold.
import { grokProxy } from '@parcha/agentrun-harness-acp';

const options = { model: 'grok-4.7', provider: { origin: 'http://127.0.0.1:9', credential: () => 'key' } };
grokProxy({ ...options, caller: async () => undefined });
// @ts-expect-error A proxy with no caller cannot be made.
grokProxy(options);
