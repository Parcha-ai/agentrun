---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
New computer provider `archil`, on Archil's persistent sandboxes (`providerFor("archil", { apiKey, region })`, subpath `/archil`). It takes the key `ARCHIL_API_KEY` and the `archilRegion` setting, which has no default. Its run folder is the new mount kind `disk`, `{ kind: "disk", disk, region, folder }`: a subdirectory of an Archil disk that Archil mounts at `/workspace` itself, with no token in the computer. A disk in another region than the provider's is refused in words before any call.
- The `disk` SDK goes from 1.12.0 to 1.15.1.
- A descriptor setting may say `required: true`; serve has its provider not set up, and refuses an agent's computer on it in words, until the server names the setting. `archilRegion` is one, so serve offers no Archil sandbox yet. Settings → Computers and the box offers show such a provider not ready, naming the setting.
- serve never gives a provider that takes a `disk` mount a synced folder, and makes no disk mount yet, so it refuses an agent's computer on one in words.
- New conformance case `mount.disk-durable`: a file written by `files.write` and one written by a program at `/workspace` are read through the disk once the computer is deleted.
- A `MachineHost` may declare `parks: "pause"` and give `pause`, `resume` and `start`. The adapter calls none of them yet.
- A conformance module may give its own `cases`, which the CLI runs after the shared ones, and `--only` takes their ids.
- serve prices Archil's time at its list prices when no setting names one: $0.055 a vCPU-hour and $0.020 a GiB-hour. A setting still wins, and a setting that can't be read leaves the time unpriced.
