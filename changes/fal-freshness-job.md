---
packages: repo
kind: ci
---
A weekly job (`.github/workflows/fal-freshness.yml`, `scripts/fal-freshness.mjs`) holds serve's fal pricing table (`fal-price.ts`, now readable as `falTable()`) against fal's public model catalog and files what it finds in one issue:
- endpoints the table names that fal no longer lists or will retire, with fal's replacement;
- endpoints fal lists in a family billed by its settings that the table does not decide, which a capped run refuses;
- the image, video and audio models fal added in the last eight days;
- with a fal key as a repository secret, each named endpoint whose unit or base rate on fal's pricing API differs from the one the table decided.

It also counts the image, video and audio models fal lists that the table does not name. The catalog is read in a step with no secret, and only the fields the report checks reach the step that holds the key. A check that fails keeps the issue open. The job only reports: it changes no price, unit or rate.
