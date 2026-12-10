import type { NextConfig } from 'next';

const config: NextConfig = {
  // Keep the interpreter out of the bundle: it runs in the Node.js server as installed.
  serverExternalPackages: ['@parcha/agentrun-dsl', '@parcha/agentrun-jev'],
};

export default config;
