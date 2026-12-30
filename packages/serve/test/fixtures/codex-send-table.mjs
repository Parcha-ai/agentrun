// Let a test hold the return from a real Codex send while the session continues its turn.
export const boundary = { sent() {} };

export function entries(builtins) {
  return {
    codex: {
      async adapter(...args) {
        const adapter = await builtins.codex.adapter(...args);
        const open = adapter.open.bind(adapter);
        adapter.open = async (...args) => {
          const session = await open(...args);
          const send = session.send.bind(session);
          session.send = async (...args) => {
            await send(...args);
            await boundary.sent(session);
          };
          return session;
        };
        return adapter;
      },
    },
  };
}
