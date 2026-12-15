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

export type CommandEvent =
  | { kind: 'heartbeat'; worker: string; token: unknown }
  | { kind: 'dispatch'; worker: string; token: string }
  | { kind: 'expire' }
  | { kind: 'reap' }
  | { kind: 'append'; token: unknown; batch: EventBatch }
  | { kind: 'complete'; token: unknown; digest: string; result?: unknown; error?: string }
  | { kind: 'request-expiry' }
  | { kind: 'finish-request' }
  | { kind: 'revoke' };

export type CommandReply =
  | { kind: 'dispatched'; command: RemoteCommand }
  | { kind: 'waiting'; until: number }
  | { kind:
      'none' | 'missing' | 'busy' | 'renewed' | 'expired' | 'acknowledged' | 'accepted'
      | 'lease-refused' | 'replay-mismatch' | 'batch-gap' | 'too-large' | 'request-expired' | 'terminal' };
type CommandMove =
  | CommandReply
  | { kind: 'delete' }
  | { kind: 'save'; next: RemoteCommand; reply: CommandReply };

export function remoteCommandOf(value: unknown, owner: string, id: string): RemoteCommand | undefined {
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

export const commandCutoff = (command: RemoteCommand) => command.state === 'leased'
  ? Math.min(command.lease_expires_at ?? 0, command.deadline_at) : command.deadline_at;
export const leaseEnded = (command: RemoteCommand, at: number) => commandCutoff(command) <= at;

export const receiptEnded = (command: RemoteCommand, at: number) =>
  command.state !== 'queued' && command.state !== 'leased' && command.created_at + RECEIPT_MS < at;

const pending = (command: RemoteCommand) => command.state === 'queued' || command.state === 'leased';
const sameLease = (command: RemoteCommand, token: unknown) => typeof token === 'string' && command.lease_token === token;
const stopRequest = (command: RemoteCommand): RemoteCommand => ({
  ...command, state: 'cancelled', error: 'The requesting run stopped; cancel the source operation.',
});

export function commandMove(command: RemoteCommand, event: CommandEvent, at: number): CommandMove {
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
    case 'append': {
      if (command.state !== 'leased' || !sameLease(command, event.token) || leaseEnded(command, at))
        return { kind: 'lease-refused' };
      const prior = command.batches.find(batch => batch.sequence === event.batch.sequence);
      if (prior) return { kind: prior.hash === event.batch.hash ? 'accepted' : 'replay-mismatch' };
      if (event.batch.sequence !== command.batches.length) return { kind: 'batch-gap' };
      const next = { ...command, batches: [...command.batches, event.batch] };
      if (Buffer.byteLength(JSON.stringify(next)) > 8_000_000) return { kind: 'too-large' };
      return { kind: 'save', next, reply: { kind: 'accepted' } };
    }
    case 'complete': {
      if (!sameLease(command, event.token)) return { kind: 'lease-refused' };
      if (command.state === 'complete')
        return { kind: command.completion_hash === event.digest ? 'accepted' : 'replay-mismatch' };
      if (command.state !== 'leased' || leaseEnded(command, at)) return { kind: 'lease-refused' };
      return {
        kind: 'save',
        next: {
          ...command, state: 'complete', completion_hash: event.digest,
          ...(event.error ? { error: event.error } : { result: event.result }),
        },
        reply: { kind: 'accepted' },
      };
    }
    case 'request-expiry': {
      if (!pending(command)) return { kind: 'terminal' };
      const until = commandCutoff(command);
      if (until > at) return { kind: 'waiting', until };
      return { kind: 'save', next: stopRequest(command), reply: { kind: 'request-expired' } };
    }
    case 'finish-request': {
      if (pending(command)) return { kind: 'save', next: stopRequest(command), reply: { kind: 'none' } };
      if (command.state !== 'complete') return { kind: 'none' };
      const { result: _result, ...receipt } = command;
      return { kind: 'save', next: { ...receipt, payload: {}, batches: [] }, reply: { kind: 'none' } };
    }
    case 'revoke':
      return pending(command) ? {
        kind: 'save',
        next: { ...command, state: 'cancelled', error: 'Connector revoked.' },
        reply: { kind: 'none' },
      } : { kind: 'none' };
  }
}
