import { cartTotal } from "./cart.mjs";
import { slug } from "./catalog.mjs";
import { clubPrice, nextRenewal } from "./club.mjs";
import { price } from "./money.mjs";

const safe = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const page = (title, body) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${safe(title)} · Mug Shop</title><link rel="stylesheet" href="/style.css"></head>
<body>
<header><a class="logo" href="/">Mug Shop</a><form action="/search"><input name="q" placeholder="Search"></form><nav><a href="/club">Coffee club</a><a href="/cart">Cart</a></nav></header>
<main>${body}</main>
</body>
</html>`;

const tile = (p) => `<a class="tile" href="/products/${slug(p.name)}"><span class="art">${p.art}</span><b>${safe(p.name)}</b><span>${price(p.price)}</span></a>`;
const tiles = (products) => `<div class="tiles">${products.map(tile).join("")}</div>`;

export const homePage = (products) => page("Home", `<h1>Good mugs. Better coffee.</h1>${tiles(products)}`);

export const searchPage = (query, found) => page("Search", `<h1>Results for “${safe(query)}”</h1>${tiles(found)}`);

export const productPage = (p) => page(p.name, `<div class="product"><span class="art">${p.art}</span><div><h1>${safe(p.name)}</h1><p>${safe(p.about)}</p><p class="price">${price(p.price)}</p><button>Add to cart</button></div></div>`);

export const cartPage = (lines) => page("Cart", `<h1>Your cart</h1><table>${lines.map((l) => `<tr><td>${safe(l.product.name)}</td><td>${l.qty}</td><td>${price(l.product.price)}</td></tr>`).join("")}</table><p class="price">Total ${price(cartTotal(lines))}</p>`);

export const clubPage = (members, today) => page("Coffee club", `<h1>The coffee club</h1><p>A new bag of beans each month.</p><p class="price">${price(clubPrice({ since: today.toISOString().slice(0, 10) }))} a month</p><table>${members.map((m) => `<tr><td>${safe(m.name)}</td><td>renews ${nextRenewal(m.renewed)}</td><td>${price(clubPrice(m))}</td></tr>`).join("")}</table>`);

export const missingPage = () => page("Not found", `<h1>We looked everywhere.</h1><p>That page is not in the shop. <a href="/">Go back to the mugs</a>.</p>`);
