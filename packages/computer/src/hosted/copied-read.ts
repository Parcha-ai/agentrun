// The answers a hosted connection gave out of a copy it had downloaded (./download.ts), and not from the daemon: an
// answer reads the same either way, so a caller that wants to say how its bytes came asks here.
const copied = new WeakSet<object>();

/** `answer`, noted as given out of a downloaded copy. */
export function fromCopy<T extends object>(answer: T): T {
	copied.add(answer);
	return answer;
}

/** Whether `answer` (a read's result, the object itself) was given out of a downloaded copy. */
export const readFromCopy = (answer: object): boolean => copied.has(answer);
