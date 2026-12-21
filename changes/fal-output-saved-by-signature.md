---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job's output is saved by what its bytes are: when fal or its file host declares another type than the bytes show (a PNG called image/jpeg), an output whose signature is an image, audio, video or .glb type is saved under that type's extension instead of being refused, so a media program no longer fails after collecting it. Bytes of no such type are refused as before, and web_save keeps every check.
- Why an output was not saved is now kept in the run's journal with its job and said on the runner's log, and a media run that fails on an unexpected error logs what threw and where, by run id.
