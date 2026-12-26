---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's timeline rows that hold what the server told the run's model about its computer (where it reaches on the network, where the run's files are) now also carry `phase: "model_note"`. They ask nothing of a person, so a client can leave them out without reading their words, and the console does. The rows a person should see, such as a replaced computer or a folder's sync that did not finish, never carry it. The rows' words, their place, what is stored and what the model is told are unchanged, and runs recorded before this release show the field too.
