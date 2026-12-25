---
packages: repo
kind: ci
---
The tests of a run that goes on on a model key count the keys of model requests alone. Any other request to the test's gateway is answered 404 and not counted.
