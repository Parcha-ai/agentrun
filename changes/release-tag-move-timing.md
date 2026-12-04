---
packages: repo
kind: ci
---
Each release times one dist-tag move on the launcher it uploaded. A throwaway tag goes on the uploaded version, both packuments are read every 2 seconds until each shows it, and the tag comes off. The step summary and `.release/tag-move.json` say how long npm took, or that npm refused the move. `latest` and the package page stay as the upload left them, and the step never fails the release.
