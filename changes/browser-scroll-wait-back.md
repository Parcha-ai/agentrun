---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: feature
---
An agent's browser takes three more `run` actions, and its agent is no longer offered JavaScript, which that browser always refused.
- `scroll` goes `down` or `up` about one screen, or to the `top` or `bottom`; an `id` scrolls the panel that holds that element. It answers where it ended and whether the page grew.
- `wait` takes `seconds`, at most 30 in all in one call. Stopping the run, or taking the browser over, ends it within about a second.
- `back` goes back one page in the tab, in a single-page app too. With no earlier page it is refused and the page stays where it is.
- `cdpDriver()` marks its factory `actionsOnly`: `run`'s schema, its description and the prompt section then leave `code` out. A driver without the mark, `stagehandDriver()` among them, keeps the text, the inputs and the behavior it had.
- In a run's timeline, a `goto` action reads "Opened" and the site, and scroll, wait and back each say what they did.
