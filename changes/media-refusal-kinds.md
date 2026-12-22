---
packages: @parcha/agentrun-serve
kind: fix
---
A media run whose submit is refused now says which refusal it was, so the caller and the operator can each act on it.
A model the agent does not list, on an agent held to its listed models (`only_listed`), ends as `model_not_listed`. Input fields the model's input schema does not take, or a required one left out, end as `input_fields`. Both sentences name the model id the program gave, and only where it reads as a fal model id. No other caller text reaches the error.
Every `media_failed` error, and the `output_invalid` a media program's output path or name gets, now serves `details.reason` from its kind. A host can then tell the caller's own refusal from the platform's failure without reading the words:
  - `refused`: the program or its input, for the kinds named as the caller's;
  - `platform`: this server's, the gateway's or the catalog's own failure, fal's answer that it does not serve a model the catalog had no row for, and any kind not named as the caller's (so a new kind keeps paging until it is named);
  - `limit`: the run's own budget had no room for the step. Its message now says to raise the run's cost cap (`max_cost_usd`).
  - `platform` also covers a step whose provider allowance and the run's pool are spent while another provider's allowance still holds budget: the run's split refused it, not its budget, and the message says so.
A moderation block of the input serves none.
A submit refused for this server's or the gateway's own reasons (its prices, its key, its route) used to end with the class `refused`. It now ends with the class `platform`, and its error stays the `run_failed` it was.
The runner's media failure line adds `refusal=`. For an input refusal it gives the refusal's name and the model (`input=input_fields model=demo/edit`), never the input. For a refusal of ours it gives our own words, with the gateway's status and error type.
