import { readFileSync } from "node:fs";
import { bySlug, search } from "./catalog.mjs";
import { limiter } from "./limit.mjs";
import { ordersCsv } from "./orders.mjs";
import { cartPage, clubPage, homePage, missingPage, productPage, searchPage } from "./pages.mjs";

const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
const html = (body, status = 200) => ({ status, headers: { "content-type": "text/html; charset=utf-8" }, body });
const json = (value, status = 200) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

/** The shop as one function: a request in, an answer out. `data` holds what it sells and has sold. */
export function shop({ products, orders, cart, members, now = Date.now }) {
  const allow = limiter({ max: 60, windowMs: 60_000, now });
  return ({ method = "GET", url, client = "someone" }) => {
    const { pathname, searchParams } = new URL(url, "https://mugs.example");
    if (method !== "GET") return json({ error: "read only" }, 405);
    if (pathname === "/") return html(homePage(products));
    if (pathname === "/style.css") return { status: 200, headers: { "content-type": "text/css" }, body: css };
    if (pathname === "/search") { const q = searchParams.get("q") ?? ""; return html(searchPage(q, search(products, q))); }
    if (pathname === "/cart") return html(cartPage(cart));
    if (pathname === "/club") return html(clubPage(members, new Date(now())));
    if (pathname === "/admin/orders.csv") return { status: 200, headers: { "content-type": "text/csv; charset=utf-8" }, body: ordersCsv(orders) };
    if (pathname.startsWith("/products/")) {
      const product = bySlug(products, pathname.slice("/products/".length));
      return product ? html(productPage(product)) : html(missingPage(), 404);
    }
    if (pathname === "/api/products") {
      allow(client);
      return json(products);
    }
    return html(missingPage(), 404);
  };
}
