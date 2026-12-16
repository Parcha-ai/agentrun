---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose fal job is still running when its turn ends keeps the desktop, phone or sandbox it already holds while it parks to collect the output, as a park for a person's approval does. Every wake takes the same machine back instead of starting a new one each time. The run still reads "Collecting fal output". The charge is unchanged: each claim books the time it holds the computer, as before, and the time it is kept between wakes is booked by no claim, as at every park, bounded by the delivery's 600 s wait. A sandbox the run has not started yet stays unstarted. A failed park, a lost claim, a stop or the run's end lets the machine go as before.
