import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RunsList } from "./RunsList";
import { madeRun } from "@/lib/team.fixture";
import type { Run } from "@/lib/v2";

it("says on the runs list how many workers a run leads, and nothing where the server names no team", () => {
  const leads = (id: string, workers?: number) => ({ ...madeRun(id), ...(workers === undefined ? {} : { team: { workers } }) }) as Run;
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(createElement(RunsList, { runs: [leads("a", 3), leads("b", 1), leads("c")], agentName: (id: string) => id, onOpen: () => {} }));
  const said = [...page.querySelectorAll("tbody tr")].map((row) => /Leads \d+ workers?/.exec(row.textContent ?? "")?.[0]);
  expect(said).toEqual(["Leads 3 workers", "Leads 1 worker", undefined]);
});
