/** What the shop sells and has sold, until it has a database. */
export function sample() {
  const products = [
    { id: "p1", name: "Campfire Mug", price: 1850, stock: 12, art: "🏕️", about: "Speckled enamel. Survives being dropped, and being forgotten." },
    { id: "p2", name: "Café Blend", price: 1450, stock: 40, art: "☕", about: "A medium roast that tastes of chocolate and Sundays." },
    { id: "p3", name: "Mug & Saucer", price: 2400, stock: 7, art: "🍵", about: "For people who own a saucer on purpose." },
    { id: "p4", name: "Crème Brûlée Beans", price: 1600, stock: 0, art: "🍮", about: "Dessert, but it wakes you up." },
    { id: "p5", name: "The Big One (1 L)", price: 3200, stock: 3, art: "🪣", about: "One litre. We do not ask questions." },
    { id: "p6", name: "Espresso Machine", price: 123400, stock: 2, art: "⚙️", about: "Hisses, gleams, and takes up the whole counter." },
  ];
  return {
    products,
    cart: [{ product: products[0], qty: 3 }, { product: products[1], qty: 2, discount: 10 }],
    orders: [
      { id: "1001", date: "2027-01-04", customer: "Ada", total: 5550 },
      { id: "1002", date: "2027-01-04", customer: "Bean, Bean & Sons", total: 2610 },
      { id: "1003", date: "2027-01-05", customer: "Grace", total: 123400 },
    ],
    members: [
      { name: "Ada", since: "2025-03-31", renewed: "2027-01-31" },
      { name: "Grace", since: "2026-11-12", renewed: "2027-01-12" },
    ],
    signups: [{ email: "ada@example.com" }, { email: "Ada@Example.com" }, { email: "grace@example.com " }],
  };
}
