-- runners: breaking
-- The store's schema on Postgres, version 37: no table changes, only the runner floor, which rises to 37, and the
-- version store_meta keeps. Applied once, after 0036, inside the transaction migrate.ts opens. Never edit this file once
-- applied: a change is a new file.
--
-- A runner of an earlier build knows 36 and still claims from a store at 36, beside this server: nothing in the schema
-- stops it. But it chooses a run's model differently from what this server admits. It refuses a namespaced gateway id
-- (agent-model/fireworks/kimi-k3) by its own name check, after the run's sandbox has started, where this build runs it.
-- So the floor rises with this file. Every runner since the floor is read on a timer (runner/main.ts watchFloor) reads
-- it at its next lease renewal: one that knows less claims nothing more, hands its runs back, says why ("its runner floor
-- rose to 37, above the version this runner knows (36)") and exits 3. A runner that is not running reads it at its next
-- start and is refused (RunnerBelowFloor). This build's runner knows 37 and runs.

UPDATE store_meta SET schema_version = 37 WHERE singleton = 1;
