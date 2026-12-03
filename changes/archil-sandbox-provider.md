---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
New computer provider `archil`, on Archil's persistent sandboxes (`providerFor("archil", { apiKey, region })`, subpath `/archil`). It takes the key `ARCHIL_API_KEY` and the `archilRegion` setting, which has no default. The run's folder is the shared Archil mount (mount kind `archil`): the image's root helper mounts it at `/workspace` with the run's own minted token, given on its stdin. Archil's native sandbox mount is never used, because its client's token, readable by root in the box, reaches the disk's other folders.
- A Mode 2 server offers Archil's sandbox with the Archil account key and region it already holds: `ARCHIL_API_KEY` reads the sealed account key when no key is saved under that name, and `archilRegion` is the Archil settings' region. Settings → Computers, the box offers, a run's readiness, the janitor and a run's end all read them so. A region with no Archil exec (`gcp-us-central1`) names none, so the sandbox is not set up there. Mode 1 refuses it and says Archil on would seat it.
- A command an exec starts in the background outlives the exec: the exec reads its exit code off marks on both streams and detaches before its shell ends.
- Archil's sandbox stores its labels packed, and its conformance leftover sweep reads them so.
- The daemon's upload is gzipped and compressed once per daemon path, ahead of the first create. A create waits for the vendor's listing beside the daemon's upload, install and mount, instead of after init boots.
- The `disk` SDK goes from 1.12.0 to 1.15.1.
- A descriptor setting may say `required: true`; serve has its provider not set up, and refuses an agent's computer on it in words, until the server names the setting. Settings → Computers and the box offers show such a provider not ready, naming the setting.
- The words for a server with no Docker now list Archil among the vendor sandboxes.
- A run's park pauses its Archil sandbox: a `MachineHost` that declares `parks: "pause"` (with `pause` and `resume`) makes its provider declare release `stop` and `capabilities.parks` `"pause"`. Its release stop pauses the machine, keeping memory, processes and mount, and attach of a paused machine resumes it and reads it back. serve pauses a kept computer at the park when its provider says so, and the resume takes back the same machine; a pause that fails leaves it running, kept as before. A sandbox stopped otherwise (by its vendor) is refused by attach as before, so serve deletes it and the run goes on on a new one, the folder kept.
- A conformance module may give its own `cases`, which the CLI runs after the shared ones, and `--only` takes their ids.
- serve prices Archil's time at its list prices when no setting names one: $0.055 a vCPU-hour and $0.020 a GiB-hour. A setting still wins, and a setting that can't be read leaves the time unpriced.
