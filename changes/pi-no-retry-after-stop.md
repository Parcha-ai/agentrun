---
packages: @parcha/agentrun-serve
kind: fix
---
pi asks nothing again once the run is stopped for good. A run stopped for good (a computer that could not start, a paid call settled past the run's cap) refuses its next model request in the stop's own words, and pi asks a refused request again when its error reads as a passing failure, such as "answered with an error (HTTP 503)" from a disk provider. The run then waited on pi's retries instead of failing. The runner now turns pi's retries off once the run is stopped for good, whatever the stop's words, so the turn ends at once. The run's end and summary are unchanged.
