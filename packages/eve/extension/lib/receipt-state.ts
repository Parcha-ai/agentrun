import type { TurnRecord } from './lifecycle.js';

type RetirementReason = 'deadline' | 'invalid-evidence' | 'not-continuable';
type ReceiptDisposition =
  | { kind: 'pending' | 'checkpointed' | 'submitted'; row: TurnRecord }
  | { kind: 'retired'; row: TurnRecord; reason: RetirementReason | 'unrecorded' };

export type ReceiptMove =
  | { kind: 'checkpoint'; saved: TurnRecord }
  | { kind: 'accept'; runId: string }
  | { kind: 'retire'; runId: string; reason: Exclude<RetirementReason, 'invalid-evidence'> }
  | { kind: 'invalidate'; turn?: { id: string } };

export function receiptOf(row: TurnRecord): ReceiptDisposition {
  if (row.submitted) return { kind: 'submitted', row };
  if (row.expired) return { kind: 'retired', row, reason: 'unrecorded' };
  return { kind: row.shadow ? 'checkpointed' : 'pending', row };
}

export function pendingReceipt(row: TurnRecord): boolean {
  const { kind } = receiptOf(row);
  return kind === 'pending' || kind === 'checkpointed';
}

function retired(row: TurnRecord, reason: RetirementReason): ReceiptDisposition {
  const expired = { ...row, expired: true } as const;
  return expired.submitted ? receiptOf(expired) : { kind: 'retired', row: expired, reason };
}

export function moveReceipt(row: TurnRecord, move: ReceiptMove): ReceiptDisposition {
  const current = receiptOf(row);
  if (move.kind === 'invalidate') {
    const pending = current.kind === 'pending' || current.kind === 'checkpointed';
    return pending && (!move.turn || move.turn.id === row.source.turnId) ? retired(row, 'invalid-evidence') : current;
  }
  const runId = move.kind === 'checkpoint' ? move.saved.receipt.run_id : move.runId;
  if (row.receipt.run_id !== runId) return current;
  switch (move.kind) {
    case 'checkpoint':
      // A stale snapshot cannot replace a terminal row. The running submission can still finish.
      return current.kind === 'retired' || current.kind === 'submitted' ? current : receiptOf({ ...move.saved });
    case 'accept': return receiptOf({ ...row, submitted: true });
    case 'retire': return retired(row, move.reason);
  }
}
