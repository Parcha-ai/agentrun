---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `confirm` in `AGENTRUN_DEVICE_ANSWERS` an agent's question can ask for a yes to what it says (`wants: "confirm"`), and a client answers with that yes and its time, after the device's own lock let the person through. The server takes the client's word for that check. The yes is no proof of who gave it and approves no tool call: one that waits for an approval still waits. A no is an answer in words. Without it in the setting no question can ask for one and none is taken.
