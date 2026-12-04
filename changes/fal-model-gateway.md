---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
A built-in `fal` tool makes one fal job (an image, a video, audio) through the model gateway at `AGENT_MODEL_BASE_URL` on the run's own model key, the way the run's model requests go: the server holds no fal key and sends none. An agent lists the models it may use and the price of one job of each in its own tool settings, `definition.tool_settings.fal.models`; a model not listed is refused unsent, and each id reaches its own route alone. The tool submits, waits up to 10 minutes, and saves each output under `media/` through `web_save`'s guard; a longer job answers its `request_id`, which a later call collects at no new charge. The run's cap holds the job's price before it is sent, and the job is booked once on fal's `tools` line marked `on_model_key` (new on GET /runs/{run_id}/usage), which `cost.tools_usd` leaves out because the gateway bills the key for it. A run with no model key of its own makes no job.
