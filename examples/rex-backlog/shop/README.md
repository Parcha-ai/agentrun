# Mug Shop

A small shop for mugs, coffee and a monthly coffee club. It is plain Node with no dependencies.

```sh
npm start   # the shop, on port 3000
npm test
```

| Where | What |
| --- | --- |
| `server.mjs` | Starts the shop |
| `src/app.mjs` | Every address the shop answers |
| `src/pages.mjs` | The pages, as HTML |
| `src/catalog.mjs` | The products, their links and the search |
| `src/cart.mjs` | What a cart costs |
| `src/orders.mjs` | Orders, and the export for accounting |
| `src/club.mjs` | The coffee club: its price and its renewal dates |
| `src/newsletter.mjs` | Who gets the newsletter |
| `src/limit.mjs` | The limit on requests to the API |
| `src/money.mjs` | How the shop writes a price |

Prices are whole cents everywhere. Each change comes with a test in `test/`.
