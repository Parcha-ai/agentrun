---
packages: repo
kind: feature
---
The TypeScript client generator can add an optional JSON body to a method that already accepts parameters or request options. Existing calls keep their argument order. To send a body, pass all three arguments after the path parameters, using `undefined` for unused parameters or options. A body passed alone without a parameter or option value raises a TypeError.
