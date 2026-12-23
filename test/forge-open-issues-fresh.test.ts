// `listOpenIssuesFresh` must say when a listing may be cut off: callers file a new issue on the
// strength of one NOT being there.
import { afterEach, expect, test } from "bun:test";
import { GiteaForge } from "../src/forge/gitea";
import { GithubForge } from "../src/forge/github";

const row = (n: number) => ({ number: n, title: `i${n}`, body: "", html_url: `https://g/i/${n}` });

function gitea(total: number, serverPageCap: number) {
  const pages: number[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    const page = Number(new URL(String(url)).searchParams.get("page") ?? 1);
    pages.push(page);
    const from = (page - 1) * serverPageCap;
    const rows = Array.from({ length: total }, (_, i) => row(total - i));
    return new Response(JSON.stringify(rows.slice(from, from + serverPageCap)));
  }) as typeof fetch;
  return { forge: new GiteaForge("o/r", { baseUrl: "https://g" } as never, fetchFn), pages };
}

test("Gitea: pages on past a server page cap below the requested limit", async () => {
  const { forge, pages } = gitea(120, 50);
  const { issues, complete } = await forge.listOpenIssuesFresh();
  expect(issues.map((i) => i.number)).toHaveLength(120);
  expect(issues.at(-1)?.number).toBe(1);
  expect(complete).toBe(true);
  expect(pages).toEqual([1, 2, 3, 4]); // the short page 3 doesn't end it, the empty page 4 does
});

test("Gitea: stopping at the page backstop is incomplete", async () => {
  const { forge } = gitea(500, 5);
  expect((await forge.listOpenIssuesFresh()).complete).toBe(false);
});

const ghRow = (n: number) => ({ number: n, title: `i${n}`, body: "", url: `https://g/i/${n}` });

function githubCli(total: number) {
  return new GithubForge("o/r", {}, async (args: string[]) => {
    if (args[0] !== "issue") throw new Error(`unexpected gh ${args.join(" ")}`);
    const limit = Number(args[args.indexOf("--limit") + 1]);
    return JSON.stringify(Array.from({ length: Math.min(total, limit) }, (_, i) => ghRow(i + 1)));
  });
}

test("GitHub CLI: complete below the 200 limit, incomplete at it", async () => {
  expect(await githubCli(199).listOpenIssuesFresh()).toMatchObject({ complete: true });
  const full = await githubCli(200).listOpenIssuesFresh();
  expect(full.issues).toHaveLength(200);
  expect(full.complete).toBe(false);
});

/** The CLI fails, so the REST fallback answers with `pageOf(page)` rows. */
function githubRest(pageOf: (page: number) => object[]) {
  return new GithubForge("o/r", {}, async (args: string[]) => {
    if (args[0] === "issue") throw new Error("boom");
    const page = /[?&]page=(\d+)|^page=(\d+)$/;
    const hit = args.map((a) => page.exec(a)).find(Boolean);
    return JSON.stringify(pageOf(Number(hit?.[1] ?? hit?.[2] ?? 1)));
  });
}
const restRow = (n: number, pr = false) => ({
  number: n,
  title: `i${n}`,
  body: "",
  html_url: `https://g/i/${n}`,
  labels: [],
  ...(pr ? { pull_request: {} } : {}),
});
const hundred = (page: number, pr: boolean) =>
  Array.from({ length: 100 }, (_, i) => restRow(page * 100 + i, pr));

const warn = console.warn;
afterEach(() => {
  console.warn = warn;
});

test("GitHub REST: only a short last page is complete", async () => {
  console.warn = () => {};
  const short = await githubRest((p) => (p === 1 ? hundred(1, false) : [restRow(1)]));
  expect(await short.listOpenIssuesFresh()).toMatchObject({ complete: true });

  const issueCap = await githubRest((p) => hundred(p, false)).listOpenIssuesFresh();
  expect(issueCap.issues).toHaveLength(200);
  expect(issueCap.complete).toBe(false);

  // Pages full of pull requests run into the page cap with hardly any issue seen.
  const pageCap = await githubRest((p) => hundred(p, true)).listOpenIssuesFresh();
  expect(pageCap).toEqual({ issues: [], complete: false });
});
