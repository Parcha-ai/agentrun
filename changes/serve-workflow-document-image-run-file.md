---
packages: @parcha/agentrun-serve
kind: fix
---
An image a workflow's decision loads straight from the server's documents folder (--documents) now opens from the run. The run graph links each decision's image as one of the run's files (`/v2/runs/{id}/files/<ref>`), which serves only the run's own folder, so an image read from the documents folder answered 404 in the node drawer. The image is now kept in the run's folder at the same ref when the decision loads it, byte for byte, and listed among the run's files. A file the run's folder already holds at that path is never replaced, and the documents folder still gains nothing.
