import { describe, expect, it } from "vitest";
import { findIssueRefs, issueRefBase } from "./issueRefLinks";

const gh = issueRefBase("https://github.com/acme/app/issues/454")!;

describe("issueRefBase", () => {
  it("derives the repo and forge root from an issue or PR URL", () => {
    expect(gh).toEqual({ repo: "https://github.com/acme/app", root: "https://github.com" });
    expect(issueRefBase("https://github.com/acme/app/pull/7/files")).toEqual(gh);
    expect(issueRefBase("https://git.example.com/forge/acme/app/pulls/3")).toEqual({
      repo: "https://git.example.com/forge/acme/app",
      root: "https://git.example.com/forge",
    });
  });

  it("returns null without an http(s) forge URL", () => {
    expect(issueRefBase("")).toBeNull();
    expect(issueRefBase(undefined)).toBeNull();
    expect(issueRefBase("javascript:alert(1)//issues/1")).toBeNull();
    expect(issueRefBase("https://github.com/acme/app")).toBeNull();
  });
});

describe("findIssueRefs", () => {
  it("links same-repo and cross-repo refs with their char range", () => {
    expect(findIssueRefs("Follow-up to #441 (see other/lib#12).", gh)).toEqual([
      { start: 13, end: 17, href: "https://github.com/acme/app/issues/441" },
      { start: 23, end: 35, href: "https://github.com/other/lib/issues/12" },
    ]);
  });

  it("matches at the string edges and before punctuation", () => {
    expect(findIssueRefs("#1", gh).map((r) => r.href)).toEqual([
      "https://github.com/acme/app/issues/1",
    ]);
    expect(findIssueRefs("(#2), #3.", gh)).toHaveLength(2);
  });

  it("ignores tokens glued to words, paths, entities and anchors", () => {
    for (const s of ["abc#1", "x/#1", "#12abc", "&#123", "page.html#3", "##", "#", "#-1"])
      expect(findIssueRefs(s, gh), s).toEqual([]);
  });
});
