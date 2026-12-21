---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job that answers FLAC, Opus or AAC audio now saves its file to the run's folder instead of answering it unsaved after the job was paid for (veed/clean-audio answers FLAC; many speech and sound models offer these formats). The bytes decide, as for every saved output: FLAC by its `fLaC` marker to a `.flac`, Opus in Ogg to an `.ogg`, AAC in ADTS frames to an `.aac`. Bytes of none of the saved types stay unsaved, and bare Opus packets with no Ogg framing are refused. A type fal declares under another name (`audio/x-flac`, `audio/x-wav`, `audio/mp3`, `image/jpg`) now names its extension, so an output at a URL with no extension saves too. `web_save` takes the same formats, the run's files serve `.flac`, `.aac` and `.opus` inline as audio, and the console plays them. SVG and other outputs stay unsaved, as before.
