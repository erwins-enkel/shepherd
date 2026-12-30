import { expect, test } from "bun:test";
import { buildPrUrl } from "../../src/forge";

test("GitHub serves PRs under /pull, Gitea under /pulls", () => {
  expect(buildPrUrl({ kind: "github", webUrl: "https://github.com/o/r" }, 576)).toBe(
    "https://github.com/o/r/pull/576",
  );
  expect(buildPrUrl({ kind: "gitea", webUrl: "https://gitea.example.com/o/r" }, 7)).toBe(
    "https://gitea.example.com/o/r/pulls/7",
  );
});

test("null without a forge, a web base or a PR number", () => {
  expect(buildPrUrl(null, 1)).toBeNull();
  expect(buildPrUrl(undefined, 1)).toBeNull();
  expect(buildPrUrl({ kind: "local", webUrl: null }, 1)).toBeNull();
  expect(buildPrUrl({ kind: "github", webUrl: "https://github.com/o/r" }, null)).toBeNull();
});
