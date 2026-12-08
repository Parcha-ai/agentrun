---
packages: @parcha/agentrun-serve
kind: feature
---
A fal model billed per second is priced without a hand-written rule when fal's public OpenAPI for it leaves one way to read the length it bills. Before, such a model was refused until someone listed it. A hand-written rule still wins.

- The rule is read from the model's input schema at `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<id>`, with no key. The read goes to fal's host over https only, follows no redirect, stops at 1 MiB and 15 s, and is kept for an hour per model, whether it gave a rule or not. A read that fails is not kept, and that job is refused.
- A rule is made only when all of these hold: the input has a `duration` field, either a number or a string whose every allowed value is a count of seconds ("5", "10"); no other field could set the length (seconds, frames, `*_ms`); nothing splits, extends or loops the output (`multi_prompt`, shots, segments, prompts, any list of parts that each have a length); nothing asks for more than one output (`num_*` other than inference steps, a count, a batch); no input video or audio whose length fal could bill, except on text-to-video, image-to-video and text-to-audio models; no setting that per-second models are billed at their own rates by (audio, resolution, quality, mode, hdr, draft, voice control) can take more than one value; and no field's description says it changes the bill.
- A job is then priced at its `duration` times fal's per-second price, like a hand-listed model. The job has to name the duration, since the model's default is not priced. The value has to be one the schema allows, inside its minimum and maximum, and a whole number where the schema takes whole seconds. A model in a family billed by its settings is still refused.
- When no rule can be made, the refusal names the condition that failed, for example "fal's OpenAPI for it gives its input multi_prompt, which can split or extend the output past its duration".
- The weekly fal model check no longer lists a new per-second model as behind when it has such a rule. With a fal key, it also counts the per-second models fal offers that have a rule and those that don't.
