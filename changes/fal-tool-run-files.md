---
packages: @parcha/agentrun-serve
kind: feature
---
The built-in `fal` tool takes a file in the run's folder as an input file: a value written `file://cwd/<path>` anywhere in a job's `input` (such as `"image_urls": ["file://cwd/refs/style.png"]`) is uploaded to fal's storage through the model gateway on the run's own key and sent to fal as the stored copy's URL. Before, input files had to be public URLs, so reference art a run was given, or an image it made earlier, could not reach an image-to-image or reference model. Each file is uploaded once per job; at most 16 files of up to 50 MiB, images, audio or video whose extension matches their bytes. A path outside the run's folder, a missing or non-media file, a server on its own fal key (no upload route) or a failed upload is refused before the job's hold, with nothing sent and nothing charged; a failed upload says it may be tried again.
