import { afterEach, describe, expect, it } from "vitest";
import { render as rawRender } from "vitest-browser-svelte";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import LinkedIssueRow from "./LinkedIssueRow.svelte";

const mounted: Array<{ unmount: () => void | Promise<void> }> = [];
async function render(
  ...args: Parameters<typeof rawRender>
): Promise<Awaited<ReturnType<typeof rawRender>>> {
  const result = await rawRender(...args);
  mounted.push(result);
  return result;
}

const HREF = "https://github.com/acme/shepherd/issues/855";

afterEach(async () => {
  for (const instance of mounted.splice(0).reverse()) await instance.unmount();
  document.body.innerHTML = "";
});

describe("LinkedIssueRow", () => {
  it("links the issue in a new tab, named by its number", async () => {
    const screen = await render(LinkedIssueRow, { props: { href: HREF, number: 855 } });
    const link = screen.getByRole("link", { name: m.gitrail_issue_label({ number: 855 }) });
    await expect.element(link).toHaveAttribute("href", HREF);
    await expect.element(link).toHaveAttribute("target", "_blank");
    await expect.element(link).toHaveAttribute("rel", "noopener");
    await expect.element(link).toHaveTextContent(m.gitrail_open_issue());
    const row = document.querySelector<HTMLElement>("section.issue-row")!;
    expect(row.getAttribute("aria-label")).toBe(m.gitrail_issue_label({ number: 855 }));
    expect(row.querySelector(".issue-num")?.textContent).toBe("#855");
    expect(row.querySelector(".issue-title")).toBeNull();
  });

  it("shows the issue title when known", async () => {
    await render(LinkedIssueRow, {
      props: { href: HREF, number: 855, title: "Move the issue link" },
    });
    const title = document.querySelector<HTMLElement>(".issue-title")!;
    expect(title.textContent).toBe("Move the issue link");
    expect(title.getAttribute("title")).toBe("Move the issue link");
  });

  it("touch: the link is a 44px target", async () => {
    await render(LinkedIssueRow, { props: { href: HREF, number: 855, touch: true } });
    const link = document.querySelector<HTMLElement>("a.gbtn")!;
    expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  });
});
