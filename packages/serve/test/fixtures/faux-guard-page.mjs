import fakeJev from "./faux-jev.mjs";

export const pages = [];
export default function judge(url, init) {
  const { state } = JSON.parse(init.body);
  if (state?.page) pages.push(state.page);
  return fakeJev(url, init);
}
