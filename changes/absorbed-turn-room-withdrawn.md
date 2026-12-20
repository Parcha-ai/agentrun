---
packages: @parcha/agentrun-serve
kind: fix
---
A run held to a turn budget counts a provider the server absorbs (`AGENTRUN_ABSORBED_PROVIDERS`) against its room again, as before the previous change that left that spend out. That change could let a run spend past its cap when the server absorbs a provider: the absorbed spend was taken out of the room the runner reads but stayed in the amount the runner's own booked spend is checked against, so a charge from another provider could go uncounted. It is withdrawn until a corrected version. Until then, an absorbed provider's spend takes room again and a later paid step may be refused for room; nothing can pass the cap. A server that absorbs no provider is unchanged.
