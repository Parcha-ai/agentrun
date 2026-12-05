---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job billed by the minutes of the media it is given (dubbing, audio isolation, speech-to-text, sync-lipsync v2) sent through a run's MCP gateway is now priced at the length its media plays: an MP3's frames or a PCM WAV's samples, never a length a file's header states. An mp4 or another file the MCP route used to price from its header is now unpriceable, so a run with a spend cap refuses it unsent, in words, and a run with no cap sends it and books an unknown charge. Media on a host other than fal's is read once, and those same bytes are measured and copied to fal's storage with fal's `upload_file` before the call; the job then leaves naming fal's copy, so fal processes the bytes that were priced. When the copy fails (an error, no answer, or a URL that is not on fal.media), a capped run refuses the job unsent. A server's own fal key (the direct route) still prices only media already on fal.media, unchanged.
