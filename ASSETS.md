# Documentation assets

The support workflow illustration and its editable source live in [docs/assets](docs/assets/README.md). The original diagram and animation use the repository's Apache-2.0 license. The bundled font has separate terms in [FONT-LICENSE.txt](docs/assets/readme-animation/assets/FONT-LICENSE.txt).

The kyb-documents template's samples are four KYB documents for one company in packages/serve/templates/kyb-documents/samples: `kyb-brisklow-coi.pdf` (SHA-256 e871a5bb494b8ebd9964f5d925100481cb071f9cd8c5311de9185803db62de33), `kyb-brisklow-ein.pdf` (SHA-256 9ed436fdaea680a0c09a2018c74208ad93185019e6213b8005f69ee98ec0e7b1), `kyb-brisklow-bank.pdf` (SHA-256 9da858c7c83c7848b2d4d9cdbdab2311ae2fae9787c1e1f528df81c2a4d476cb) and `kyb-brisklow-bank-mismatch.pdf` (SHA-256 a3278800663e029f7ace4d3dd92a6d740c3de202c4f002ceaaa9113db89b2ea8). Each was drawn from HTML by headless Chrome for this repository, its text then reset in the standard PDF fonts (Helvetica, Times, Courier), which the file names and does not embed; every company, person, office, bank, number and date in them is invented. They use the repository's Apache-2.0 license.

The computer benchmark's MobileWorld port carries one PDF, `invoice.pdf` (SHA-256 69d7b226ea81861edcba27836975e61afe6c5b072cfe8dcbc103f3d50395ef3f), in packages/computer-bench/suites/mobileworld/check-invoice-1. It is a short hand-written invoice, the PDF up to its last object; the task's setup adds the cross-reference table. It ports MobileWorld's Apache-2.0 task data, as [PORT.md](packages/computer-bench/suites/mobileworld/PORT.md) says.

The website is maintained in a separate private repository. Its artwork is outside this source release and does not acquire a license from this repository.
