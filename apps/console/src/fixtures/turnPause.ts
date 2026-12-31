// A model step refused at the turn's figure, including the server's instructions for the next message.
export const turnPause = {
  kind: "budget", limit: "turn", cap_usd: 0.05, spent_usd: 0.04, needs_usd: 0.1024, least_cap_usd: 0.11,
  said: "Not sent: this turn has spent $0.04 of the $0.05 it may cost, and the next step needs at least $0.11. Send a message to go on; a figure for its turn of at least $0.11 sends this step.",
  at: "2026-11-04T20:08:05.127Z",
} as const;
