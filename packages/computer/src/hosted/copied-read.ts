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

const copying = new WeakSet<object>();

/** `listed`, a files.list answer, noted as from a connection that reads a tar.pull from a copy it downloads. */
export function byCopies<T extends object>(listed: T): T {
	copying.add(listed);
	return listed;
}

/** Whether `listed` came from a connection that reads each tar.pull from a downloaded copy: there one large tar is cheap,
 *  and each tar costs its round trips to the host. */
export const tarsAreCopied = (listed: object): boolean => copying.has(listed);
