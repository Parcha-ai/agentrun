---
packages: @parcha/agentrun-serve
kind: feature
---
A bundled `merchant-risk` template: a workflow package that sets a merchant's category code and risk tier from its home page with decisions alone. `web_fetch` reads the page; Jev picks the category code (one of 24, or none) and says whether the page offers prohibited or restricted goods, Parallel checks public sources with that code in hand, and a code node sets the tier. Low risk is approved, medium risk goes to a person for enhanced due diligence, high risk is declined, and a page that can't be read goes to a person. The description says where `web_fetch` sends the URL under each engine, and that `kernel` keeps it on the server. A test chooses each merchant's answers and checks every tier and the unreadable page.
