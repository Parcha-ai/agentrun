---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A Docker sandbox can start from an agent's own image, at that image's own size. `AGENTRUN_DOCKER_IMAGES` lists the images an agent's computer setting may name (`computer.image`), each optionally followed by its size (`ghcr.io/acme/build-box:1 cpus=8 memory=24g pids=8192, python:3.12-bookworm`). An agent that names a listed image starts its sandbox from it, sized as listed, with any size it leaves out kept at `AGENTRUN_BOX_CPUS`, `_MEMORY` and `_PIDS`. An image that is not listed is refused when the run's computer starts, in words that name the list. Unset or blank, nothing changes: every Docker sandbox starts from `AGENTRUN_DOCKER_IMAGE` or the recipe.
- The Docker provider now declares `images` (by name, no builds), so `GET /v2/computers` shows a Docker sandbox's `own_images` while `AGENTRUN_DOCKER_IMAGES` lists an image (absent while it lists none, since every name would be refused), and the computers tools' provider list names what it takes.
- The agent editor's Computer step has an Image field for a provider that takes an agent's own image; for Docker, only while the server lists one. An image built from a spec stays in the agent's JSON and is shown, not edited.
- The server's start checks each entry as the Docker provider checks a size, and refuses one it would refuse, or a word other than `cpus`, `memory` and `pids`.
