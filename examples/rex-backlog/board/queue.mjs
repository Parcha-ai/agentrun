/** Returns a function that runs one piece of work at a time, in the order they were asked for. */
export function queue() {
  let last = Promise.resolve();
  return (work) => {
    const done = last.then(work);
    last = done.catch(() => {});
    return done;
  };
}
