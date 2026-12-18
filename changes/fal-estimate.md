---
packages: @parcha/agentrun-serve
kind: feature
---
A fal job the server can't price from its input is now held at its worst case instead of being refused, where the model's own input schema bounds one.

Before, a job of a model whose units no input sets (a video that names no duration, a Kling job with shots, a model billed per video, an image job that names no size the server can count) was refused unsent. Now it is held and booked at fal's own unit price for the model times the most the model's input schema (fal's OpenAPI for it) lets one job make:

- billed by a length of output (seconds, minutes, hours, "5 seconds"): the longest its `duration` takes, its enum's largest value or its maximum, in whole units; for a job with shots (Kling v3's `multi_prompt`), their sum where it is longer;
- per image, video, audio, generation or request: the most outputs its count fields allow (`num_images`, `num_samples`, `max_images`, ..., multiplied), 1 where it has none;
- per megapixel: that many images at the largest `image_size` it takes;
- and each times its most outputs, at the rate its settings set where the server names rates by setting (Kling v3's audio, Veo's resolution).

A job that names its own duration, count and size is priced from them exactly, as before. The job's words, on its usage line and in `POST /v2/fal/quote`'s answer, start with `estimated:`, say why its units could not be worked out and name the worst case it is held at. Such a job is booked at its hold, whatever units its output states; on the model gateway it is booked, as every job is, at what the gateway says it charged.

Never one unit or a fixed length: a job is still refused unsent where fal bills it in a unit no schema bounds (fal's generic "units", tokens, compute or input seconds, characters), where the schema states no most for what it is billed by (a lip-sync's length is its input video's), where a setting such as audio or resolution may change its rate and the server names no rate for it, and where its price is $0.

Set `AGENT_FAL_ESTIMATE=off` on the server to refuse those jobs again. The setting reaches the run's own process, where its `fal` tool holds each job, and `POST /v2/fal/quote` reads it too. With estimates on, the `fal` tool on the model gateway also takes any model fal's catalog has, not only one whose price the server can work out from its input, unless the agent holds it to its own models (`fal.only_listed`); a job no schema bounds is refused when it is made.
