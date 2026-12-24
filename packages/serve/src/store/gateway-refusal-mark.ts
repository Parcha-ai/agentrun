// A run whose starter asked for the model gateway's refusal as data (gateway-refusal.ts), and that data once an end held
// it, each kept under a setting of its own.

export const gatewayRefusalAskedKey = (runId: string): string => `gateway_refusal_asked:${runId}`;
export const gatewayRefusalKey = (runId: string): string => `gateway_refusal:${runId}`;
