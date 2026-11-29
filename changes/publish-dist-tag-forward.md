---
packages: repo
kind: ci
---
The release's publish step no longer moves an npm dist-tag back to an older version. Right before each `npm publish` it reads npm's dist-tags for the package (`scripts/publish-dist-tag.mjs --package <directory> --tag <latest|next>`, no token, 4 bounded tries). When npm's value for the tag the step would publish under is a newer version, as on a re-run of an older release's failed publish after a newer release went out, the package goes out under the `superseded` tag instead, with a warning and a step-summary line, and `latest` (or `next`) stays where it is. Dist-tags it can't read stop publishing there: that package is not published, and the packages published before it are still verified.
