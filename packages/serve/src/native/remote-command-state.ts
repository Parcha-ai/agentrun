import type { NativeEvent } from './types.js';

export const LEASE_MS = 30_000;
export const RECEIPT_MS = 24 * 60 * 60_000;

export type RemoteCommandType = 'prepare' | 'open' | 'send' | 'close';
type EventBatch = { sequence: number; events: NativeEvent[]; hash: string };

type CommandData = {
  command_id: string;
  connector_id: string;
  target_id: string;
  type: RemoteCommandType;
  session_key?: string;
  payload: unknown;
  deadline_at: number;
  created_at: number;
  // Terminal receipts retain the old lease identity for idempotent acknowledgements.
  lease_token?: string;
  lease_expires_at?: number;
  worker_id?: string;
  result?: unknown;
  error?: string;
  completion_hash?: string;
  batches: EventBatch[];
};

export type RemoteCommand = CommandData & (
  { state: 'queued' } | { state: 'leased' } | { state: 'complete' } | { state: 'cancelled' } | { state: 'unknown' }
);

export type PollEvent =
  | { kind: 'heartbeat'; worker: string; token: unknown }
  | { kind: 'dispatch'; worker: string; token: string }
  | { kind: 'expire' }
  | { kind: 'reap' };

type PollSaved = { kind: 'renewed' } | { kind: 'expired' } | { kind: 'dispatched'; command: RemoteCommand };
export type PollResult = PollSaved | { kind: 'none' } | { kind: 'acknowledged' };
type PollMove =
  | { kind: 'none' }
  | { kind: 'acknowledged' }
  | { kind: 'delete' }
  | { kind: 'save'; next: RemoteCommand; reply: PollResult };

export function pollCommand(value: unknown, owner: string, id: string): RemoteCommand | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as RemoteCommand;
  if (row.connector_id !== owner || row.command_id !== id) return;
  switch (row.state) {
    case 'queued':
    case 'leased':
    case 'complete':
    case 'cancelled':
    case 'unknown':
      return row;
  }
}

export const leaseEnded = (command: RemoteCommand, at: number) =>
  (command.lease_expires_at ?? 0) <= at || command.deadline_at <= at;

export const receiptEnded = (command: RemoteCommand, at: number) =>
  command.state !== 'queued' && command.state !== 'leased' && command.created_at + RECEIPT_MS < at;

export function pollMove(command: RemoteCommand, event: PollEvent, at: number): PollMove {
  switch (event.kind) {
    case 'heartbeat': {
      if (command.worker_id !== event.worker || typeof event.token !== 'string' || command.lease_token !== event.token)
        return { kind: 'none' };
      if (command.state === 'complete') return { kind: 'acknowledged' };
      if (command.state !== 'leased' || leaseEnded(command, at)) return { kind: 'none' };
      const next = { ...command, lease_expires_at: Math.min(at + LEASE_MS, command.deadline_at) };
      return { kind: 'save', next, reply: { kind: 'renewed' } };
    }
    case 'dispatch': {
      if (command.state !== 'queued') return { kind: 'none' };
      if (command.deadline_at <= at) return {
        kind: 'save', next: { ...command, state: 'cancelled', error: 'Command expired before dispatch.' }, reply: { kind: 'none' },
      };
      const next = {
        ...command, state: 'leased' as const, worker_id: event.worker, lease_token: event.token,
        lease_expires_at: Math.min(at + LEASE_MS, command.deadline_at),
      };
      return { kind: 'save', next, reply: { kind: 'dispatched', command: next } };
    }
    case 'expire':
      if (command.state !== 'leased' || !leaseEnded(command, at)) return { kind: 'none' };
      return {
        kind: 'save', next: { ...command, state: 'unknown', error: 'The remote command lease expired; its outcome is unknown. It was not dispatched again.' },
        reply: { kind: 'expired' },
      };
    case 'reap':
      return receiptEnded(command, at) ? { kind: 'delete' } : { kind: 'none' };
  }
}
