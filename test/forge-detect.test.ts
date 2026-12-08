import { test, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectForge } from "../src/forge";
import { GithubForge } from "../src/forge/github";

// `index.ts` wires resolveForge as (dir) => detectForge(dir, forgeMap). These
// tests cover that resolution path: an origin remote → a concrete forge.

let dir: string;

function git(...args: string[]) {
  execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "ignore", "ignore"] });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shepherd-forge-detect-"));
  git("init", "-q");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("detectForge resolves a github.com origin to a github forge with the slug", () => {
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  const forge = detectForge(dir, {});
  expect(forge).not.toBeNull();
  expect(forge!.kind).toBe("github");
  expect(forge!.slug).toBe("acme/widget");
  expect(forge instanceof GithubForge && forge.trackerHost).toBe("github.com");
});

test("detectForge fork mode: origin=fork + upstream=original → forge targets the upstream slug", () => {
  // The topology `gh repo fork --clone` produces: origin = the user's fork,
  // upstream = the original. The forge must target upstream so issues/PRs/checks
  // and the PR base all point at the repo the contributor works against.
  git("remote", "add", "origin", "https://github.com/kai/widget.git");
  git("remote", "add", "upstream", "https://github.com/acme/widget.git");
  const forge = detectForge(dir, {});
  expect(forge!.kind).toBe("github");
  expect(forge!.slug).toBe("acme/widget"); // upstream, not the fork
});

test("detectForge: upstream remote with the SAME slug as origin → not fork mode (origin slug)", () => {
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  git("remote", "add", "upstream", "https://github.com/acme/widget.git");
  const forge = detectForge(dir, {});
  expect(forge!.slug).toBe("acme/widget");
});

test("detectForge preserves the configured GitHub tracker host, including an upstream", () => {
  const map = { "github.internal": { type: "github" as const } };
  git("remote", "add", "origin", "https://github.internal/acme/widget.git");
  const origin = detectForge(dir, map);
  expect(origin instanceof GithubForge && origin.trackerHost).toBe("github.internal");
  git("remote", "set-url", "origin", "https://github.com/kai/widget.git");
  git("remote", "add", "upstream", "https://github.internal/acme/widget.git");
  const upstream = detectForge(dir, map);
  expect(upstream instanceof GithubForge && upstream.trackerHost).toBe("github.internal");
  expect(upstream?.slug).toBe("acme/widget");
});

test("detectForge names the origin's own host as originHost: github.com, an Enterprise host, a fork's origin, Gitea", () => {
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  expect(detectForge(dir, {})?.originHost).toBe("github.com");

  const ghe = { "GHE.example.com": { type: "github" as const } };
  git("remote", "set-url", "origin", "git@GHE.example.com:acme/widget.git");
  const enterprise = detectForge(dir, ghe);
  expect(enterprise?.kind).toBe("github");
  expect(enterprise?.originHost).toBe("ghe.example.com");

  // Fork mode: the tracker is the upstream's host, the origin (the fork) keeps its own.
  const map = { "github.internal": { type: "github" as const } };
  git("remote", "set-url", "origin", "https://github.com/kai/widget.git");
  git("remote", "add", "upstream", "https://github.internal/acme/widget.git");
  const fork = detectForge(dir, map);
  expect(fork instanceof GithubForge && fork.trackerHost).toBe("github.internal");
  expect(fork?.originHost).toBe("github.com");

  git("remote", "remove", "upstream");
  const gitea = {
    "git.example.com": { type: "gitea" as const, baseUrl: "https://git.example.com" },
  };
  git("remote", "set-url", "origin", "https://git.example.com/acme/widget.git");
  const giteaForge = detectForge(dir, gitea);
  expect(giteaForge?.kind).toBe("gitea");
  expect(giteaForge?.originHost).toBe("git.example.com");
});

test("detectForge returns null for a repo without an origin remote", () => {
  expect(detectForge(dir, {})).toBeNull();
});

test("detectForge returns null for a non-repo / unreadable dir", () => {
  expect(detectForge(join(dir, "does-not-exist"), {})).toBeNull();
});
