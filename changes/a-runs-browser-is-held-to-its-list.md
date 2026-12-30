---
packages: @parcha/agentrun-serve, @parcha/pi-browser, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: feature
---
A run whose launch lists hosts (`browser_only`) gets a browser that reaches those hosts and nothing else: the `archil-browser` provider's, never Browserbase's, Kernel's or one on the runner. No request sets the list yet.
- On a server that can't hold a browser to a list, or for an agent whose own computer has a browser, such a run fails before its first model call and says why.
- Claude Code is shown its screenshots, up to 1280x720. Every other harness reads the page's text and is told why it gets no picture. No session of it is recorded, and it opens on no saved sign-in.
- An adapter's facts can say that its harness passes a picture of that size on unread (`passesPictures`). Claude Code's do.
- Its time is booked and shown as a browser's, by the second. A replay and an audit of the run keep its list, and the run starts no workers.
- When a browser session of any run ended and it opened on no saved sign-in, the agent is now told it is signed out everywhere and has to sign in again.
