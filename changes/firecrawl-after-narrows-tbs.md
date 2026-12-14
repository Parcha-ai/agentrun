---
packages: @parcha/agentrun-web
kind: fix
---
A `web_search` call's `after` now only narrows a server's Firecrawl `tbs` setting, never widens it. Before, any `after` replaced the setting, so a server set to `qdr:w` could be asked for a month of results. The setting's earliest day is now read from it: `qdr:h`, `d`, `w`, `m` or `y` counted back from now and floored to the UTC day, or `cdr`'s `cd_min`. An `after` later than that becomes the range's `cd_min`, keeping the setting's `cd_max` and its other parts, such as `sbd:1`. An earlier `after` sends the setting unchanged. A setting no start date can be read from is sent unchanged: a `qdr` with a count, an unknown part, or a `cdr` with no `cd_min`. The results are still kept to `after` by the shared filter. Parallel already sent the later of the two dates; Exa and the native search take no publish-date setting.
