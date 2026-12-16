---
packages: repo
kind: fix
---
The console and the workflow UI build on postcss 8.5.34 (GHSA-6g55-p6wh-862q, GHSA-r28c-9q8g-f849), the console ships DOMPurify 3.5.1 (GHSA-hrxw-jjj6-2g2j), and the console's dev tools take ws 8.23 (GHSA-37g9-w4hg-h9qr). `pnpm audit` with dev dependencies shows no high in either project.
