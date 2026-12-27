---
packages: repo
kind: ci
---
The serve test that reads every run route for planted values now checks that each row had something to find. Every kind of run names a file it has, and the test requires that file to be served (or refused, for a withheld run). A shown run's answer must hold the run's words with the values cut; a row whose read can hold none of them says so in its name and fails once that changes. The live browser and computer reads are asked with the owner's session, as the console asks them.
