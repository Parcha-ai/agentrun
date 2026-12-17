// Like a command wake, this is a post-commit hint shared by local handles of
// the same store. A separate runner or a missed wake is covered by polling.
import { EventEmitter } from "node:events";
const changes = new EventEmitter();

export function watchUsage(where: string, read: (id: string, journal: boolean) => void) {
  changes.on(where, read);
  return () => { changes.off(where, read); };
}

export function usageWritten(where: string, id: string, journal: boolean) {
  if (changes.listenerCount(where)) queueMicrotask(() => changes.emit(where, id, journal));
}

export function watchesUsage(where: string) {
  return changes.listenerCount(where) > 0;
}
