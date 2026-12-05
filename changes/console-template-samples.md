---
packages: @parcha/agentrun-serve
kind: feature
---
The console runs a workflow on a template's samples. A template's page lists its samples (each one's name, title, file count and size), and after Apply a workflow package with samples offers Run with samples, which opens the run dialog on the agent just made. The run dialog of an agent applied from a template with samples has a Sample picker: picking one sets the input to the sample's input and attaches its files, fetched from `GET /v2/templates/{template}/samples/{file}` and sent as uploads, each path going into the input as its file is sent; another pick takes their place, and closing the dialog deletes the uploads no run named. Samples come from the template as the server serves it now.
