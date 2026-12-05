import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { MonidGrants } from "./MonidGrants";

// A monid endpoint that searches the web or reads its pages, ticked beside web_search or web_fetch: its card says, in
// the server's words (tool-names.ts builtInWebWords), that the built-in tools already do it. A warning, never a refusal:
// the card stays ticked and the save is not held.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; });

const render = (tools: string[]) => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(MonidGrants, { tools, filter: "", onChange: () => {} })));
  const card = (grant: string) => host.querySelector(`[data-tool-card="${grant}"]`) as HTMLElement;
  return { alert: (grant: string) => card(grant).querySelector('[role="alert"]')?.textContent ?? undefined, on: (grant: string) => (card(grant).querySelector("input") as HTMLInputElement).checked };
};

describe("MonidGrants: a web endpoint beside the built-in web tools", () => {
  it("warns on monid:exa/answer's card when web_search is granted, not on a data endpoint's", () => {
    const page = render(["web_search", "monid:exa/answer", "monid:apollo/people/match"]);
    expect(page.alert("monid:exa/answer")).toBe("monid:exa/answer searches the web; web_search is built in, so the agent doesn't need it.");
    expect(page.on("monid:exa/answer")).toBe(true);
    expect(page.alert("monid:apollo/people/match")).toBeUndefined();
  });

  it("warns on a wildcard whose provider has web endpoints, beside both web tools", () => {
    expect(render(["monid:exa/*", "web_search", "web_fetch"]).alert("monid:exa/*")).toBe("monid:exa/* grants exa's endpoints, which search the web or read its pages; web_search and web_fetch are built in, so the agent doesn't need them.");
  });

  it("names only the page read on a wildcard beside web_fetch alone", () => {
    expect(render(["monid:exa/*", "web_fetch"]).alert("monid:exa/*")).toBe("monid:exa/* grants exa/contents, which reads web pages; web_fetch is built in, so the agent doesn't need it.");
  });

  it("says nothing with neither web_search nor web_fetch granted", () => {
    const page = render(["read", "monid:exa/answer"]);
    expect(page.alert("monid:exa/answer")).toBeUndefined();
  });
});
