import { describe, expect, it } from "vitest";
import { filterRank, matchesFilter } from "./filter";

describe("matchesFilter", () => {
  it("keeps a row when each word of the query, case aside, is in one of its texts", () => {
    expect(matchesFilter("issue comment", "GITHUB_CREATE_AN_ISSUE_COMMENT")).toBe(true);
    expect(matchesFilter("Comment  ISSUE", "Create an issue comment")).toBe(true);
    expect(matchesFilter("octo comment", "octo", "GITHUB_CREATE_AN_ISSUE_COMMENT"), "words across texts").toBe(true);
    expect(matchesFilter("issue star", "GITHUB_LIST_ISSUES", "List issues")).toBe(false);
    expect(matchesFilter("x", undefined, "")).toBe(false);
  });
  it("an empty or blank query keeps every row", () => {
    expect(matchesFilter("", "anything")).toBe(true);
    expect(matchesFilter("   ", undefined)).toBe(true);
  });
});

describe("filterRank", () => {
  it("ranks a text that starts with the query first, then one whose words each start with a word typed, then the rest", () => {
    expect(filterRank("gma", "Gmail · gmail")).toBe(0);
    expect(filterRank("GMA", "Gmail · gmail"), "case aside").toBe(0);
    expect(filterRank("added issue", "Issue Added", "GITHUB_ISSUE_ADDED_EVENT")).toBe(1);
    expect(filterRank("added", "Star Added")).toBe(1);
    expect(filterRank("gma", "Figma · figma")).toBe(2);
    expect(filterRank("gma", "Bigmailer · bigmailer")).toBe(2);
  });
  it("an empty or blank query ranks every row first", () => {
    expect(filterRank("", "anything")).toBe(0);
    expect(filterRank("   ", undefined)).toBe(0);
  });
});
