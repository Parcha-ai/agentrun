---
packages: @parcha/agentrun-kernel
kind: fix
---
A paid-step booking stopped by a refused cost record now admits again when the only refused records were $0 give-backs (a hold let go with nothing spent), and each one was written when it was asked again. Before, one refused write stopped the booking for the rest of its claim even after its retry landed, so a media batch whose sizing hold was given back on a retry was never sent. Every other refusal still stops the booking for its claim: a charged or unknown cost, a retry asked at a different figure, a zero that is not an explicit give-back, a refusal while a stop signal holds, or a booking with a host's own stop. A $0 give-back that landed and then answered refused leaves one extra $0 record of that step, read once. The runner's own ledger closes the step once. The run's next claim books a refused step exactly as before.
