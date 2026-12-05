---
packages: @parcha/agentrun-web, @parcha/agentrun-serve, @parcha/pi-browser
kind: feature
---
`web_fetch` has a budget of new pages per destination host: 600 a minute and 6,000 an hour for one run, and 1,200 a minute and 12,000 an hour for one workspace's runs together. A read past it is refused before anything is sent, to a provider or to the host. The tool answers a failed page whose `refused` names the limit, the host and when it lifts, and the run goes on. A part of a page the run already holds is never counted, and other hosts are fetched as before. A model reading pages one call at a time never comes near the budget. What reaches it is a script or a wide map fetching one host as fast as it can, or a crawl of thousands of one site's pages.
- A run in a process of its own asks its runner, which counts the claim's run and the workspace it reads from the store. A run cannot name another run's workspace. A run in no workspace is held to its own budget alone.
- Counts are kept in memory by each runner process. A host is its whole hostname, so a site's subdomains are counted apart.
- Each refusal is logged once as `web_fetch_budget`, with the run, the scope, the window, the limit and when it lifts. The line never carries the host or the URL.
- A redirect to another host is counted against that host before it is followed, once a read. A redirect to a host whose budget is spent is refused in the same words, and that host is never dialled.
- Where a run's tools run in the server's own process, a refusal's log line names the run's id, and a run's counts carry across its claims.
- `@parcha/agentrun-web`: `WebConfig.admit(host)` is asked before a fetch sends a read. Words refuse the read; a throw refuses it too, and so does no answer within `bounds.admitMs` (`ADMIT_MS`, 10 seconds). A URL no read sends (another port, a user name or password, an href past `URL_MAX`) is never asked about, so it spends no host's budget. `hostOf(url)` gives the host it is asked with. It is asked again before the direct fetch follows a redirect to a host the read was not admitted for.
- `@parcha/pi-browser`: `publicFetch` and `publicDownload` take `beforeRedirect(url)`, asked with each redirect's target once its checks pass and before it is dialled. What it throws ends the fetch there.
