import { codeMode as createCodeMode } from '../../dist/code-mode.js';

export * from '../../dist/code-mode.js';

// The test's logger identifies its drive among the concurrent fixtures.
export const observeCodeMode = new Map();

export function codeMode(deps) {
  const code = createCodeMode(deps);
  observeCodeMode.get(deps.log)?.(code);
  return code;
}
