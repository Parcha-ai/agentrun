// Typechecked with the serve package (tsconfig.test.json), never run: what only a server imports comes from
// "@parcha/agentrun-web/server", a caller's names from the package itself, and a search asks { objective, queries?, n? }.
// Each @ts-expect-error line must fail to typecheck; one that passes fails the check.
import type { Breaker, Receipt, SearchInput, Web } from "@parcha/agentrun-web";
import { createWeb, searchBreaker, searchText, webFetchText } from "@parcha/agentrun-web";
import type { FetchTry, SearchAsk, WebProvider } from "@parcha/agentrun-web/server";
import { fitSearch, parallelSearchFee, searchArgs } from "@parcha/agentrun-web/server";
import { linksOf } from "@parcha/agentrun-web/text-urls";
// @ts-expect-error a server's piece is not in the package's entry: it is in ./server
import { fitSearch as fromRoot } from "@parcha/agentrun-web";

declare const web: Web;
export const made: Web = createWeb({ order: { search: ["exa-keyless"], fetch: [] } });
export const breaker: Breaker = searchBreaker();
export const asked: SearchInput = { objective: "widgets", queries: ["widgets delaware"], n: 3 };
export const objectiveOnly: SearchInput = { objective: "widgets" };
export const found: Promise<{ receipt: Receipt }> = web.search({ objective: "widgets", queries: ["widgets delaware"] }, { n: 3 });
// What a model reads for each tool's answer, from the package itself.
export const searched: Promise<string> = web.search({ objective: "widgets" }).then(({ answer }) => searchText(answer));
export const fetched: Promise<string> = web.fetch("https://example.org/").then(({ answer }) => webFetchText(answer));
export const pieces = [fitSearch, parallelSearchFee, searchArgs, linksOf, fromRoot] as const;
export type Pieces = [FetchTry, SearchAsk, WebProvider];

// @ts-expect-error a string is no search: give it as the objective
web.search("widgets");
// @ts-expect-error the deprecated query is gone: give objective and queries
web.search({ query: "widgets" });
// @ts-expect-error the deprecated query is gone beside an objective too
web.search({ objective: "widgets", query: "widgets delaware" });
// @ts-expect-error a search needs its objective
web.search({ queries: ["widgets"] });
