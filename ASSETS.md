# Documentation assets

The support workflow illustration and its editable source live in [docs/assets](docs/assets/README.md). The original diagram and animation use the repository's Apache-2.0 license. The bundled font has separate terms in [FONT-LICENSE.txt](docs/assets/readme-animation/assets/FONT-LICENSE.txt).

The kyb-documents template's samples are four KYB documents for one company in packages/serve/templates/kyb-documents/samples: `kyb-brisklow-coi.pdf` (SHA-256 66ccce0b39dd8646a23e515abe364342f7c5cef7719ed2b1953e52cd87ec94ce), `kyb-brisklow-ein.pdf` (SHA-256 20e77b26b1028a010e751c40ca9e4ff8e6af98e7850720f8fc01211c80323aae), `kyb-brisklow-bank.pdf` (SHA-256 c762730829df31fa862e49aff14f2671e0684dff28a4f6baac7951e44b1392ab) and `kyb-brisklow-bank-mismatch.pdf` (SHA-256 72874035429560ce747fda9b9a272627f65885c8d38eadf13eb735ac94ca3314). Each was drawn from HTML by headless Chrome for this repository, its text then reset in the standard PDF fonts (Helvetica, Times, Courier), which the file names and does not embed; every company, person, office, bank, number and date in them is invented. They use the repository's Apache-2.0 license.

The computer benchmark's MobileWorld port carries one PDF, `invoice.pdf` (SHA-256 69d7b226ea81861edcba27836975e61afe6c5b072cfe8dcbc103f3d50395ef3f), in packages/computer-bench/suites/mobileworld/check-invoice-1. It is a short hand-written invoice, the PDF up to its last object; the task's setup adds the cross-reference table. It ports MobileWorld's Apache-2.0 task data, as [PORT.md](packages/computer-bench/suites/mobileworld/PORT.md) says.

The website is maintained in a separate private repository. Its artwork is outside this source release and does not acquire a license from this repository.
