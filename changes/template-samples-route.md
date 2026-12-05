---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/templates/{template}/samples/{file}` serves a file one of a template package's samples names, byte for byte, as a download (its type by its name, `nosniff`), under the same workspace scope as the template's read: a file no sample names, or a package the request does not see, is 404. A run on a sample uploads each file and names them in `file_ids`, so each lands at `inputs/<file>`. An uploaded package's samples are served the same way.
