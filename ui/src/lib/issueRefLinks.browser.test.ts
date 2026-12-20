import { describe, expect, it } from "vitest";
import { issueRefBase, linkifyIssueRefs } from "./issueRefLinks";

const base = issueRefBase("https://github.com/acme/app/issues/1")!;

describe("linkifyIssueRefs", () => {
  it("links every ref without changing the text", () => {
    const body = document.createElement("div");
    body.innerHTML = "<p>#4 and other/lib#5</p><ul><li><strong>#6</strong></li></ul>";
    const text = body.textContent;
    linkifyIssueRefs(body, base);
    const links = [...body.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/acme/app/issues/4",
      "https://github.com/other/lib/issues/5",
      "https://github.com/acme/app/issues/6",
    ]);
    expect(links.every((a) => a.target === "_blank" && a.rel === "noopener noreferrer")).toBe(true);
    expect(body.textContent).toBe(text);
  });

  it("leaves code, pre and existing links alone", () => {
    const body = document.createElement("div");
    body.innerHTML = '<code>#1</code><pre>#2</pre><a href="https://example.com">#3</a>';
    const html = body.innerHTML;
    linkifyIssueRefs(body, base);
    expect(body.innerHTML).toBe(html);
  });
});
