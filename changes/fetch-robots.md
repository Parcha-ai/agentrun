---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: feature
---
`web_fetch` and `web_save` read a host's robots.txt once a run is past its first 10 new pages of that host. Past them, a page goes only where the host's robots.txt allows it for `AgentRun`, or for `*` where it names no group for `AgentRun`, as RFC 9309 reads it: the longest matching rule decides, Allow on a tie, with `*` and `$` patterns, and an escaped unreserved character in a rule or a path (`%70` for `p`) compares as that character, as RFC 9309 says. A page it does not allow is refused before anything is sent, and the tool answers a failed page or save whose `refused` names robots.txt. The run goes on, and pages robots.txt allows, and other hosts, are fetched as before.
- robots.txt is fetched through the public-host guard with AgentRun's User-Agent, at most 512 KiB of it, once an origin a run, and kept an hour. A web_save's wait for it counts against the save's time, and a stopped save stops waiting. A 4xx allows every page. A timeout, a 5xx or a failure allows every page too, and robots.txt is asked again after 5 minutes.
- A run's first 10 pages of a host are counted by hostname, across web_fetch and web_save. A redirect to another host is checked before it is followed. A redirect within a host is followed unchecked.
- A page robots.txt refuses is not counted against web_fetch's budget of new pages per host. The first refusal per origin is logged once as `web_robots_refused`, with the run. The log line never carries the host or the URL.
- `@parcha/agentrun-web`: `WebConfig.admit` is asked with the URL as parsed as well as the host: `admit(host, url)`.
