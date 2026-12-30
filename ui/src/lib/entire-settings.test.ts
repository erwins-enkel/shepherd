import { describe, expect, it } from "vitest";
import { entireExpiry, renewCommands, repoFindings, setupCommands } from "./entire-settings";
import type { EntireRepo } from "./types";

const DAY = 86_400_000;
const HOST = "aws-eu-central-1.entire.io";
const repo = (slug: string, over: Partial<EntireRepo> = {}): EntireRepo => ({
  slug,
  host: HOST,
  permission: "write",
  ...over,
});

describe("entireExpiry", () => {
  it("counts from the secret's creation, and refuses a lifetime that can't be right", () => {
    expect(entireExpiry(0, 90, DAY)).toBe(90 * DAY);
    expect(entireExpiry(0, 10, 10 * DAY)).toBeNull();
    for (const days of [null, 0, 366, 1.5]) expect(entireExpiry(0, days, 1)).toBeNull();
  });
});

describe("repoFindings", () => {
  it("tells no access, another host, read-only and fine apart", () => {
    expect(repoFindings([], HOST)).toEqual({ kind: "none" });
    const other = repo("et/a/b", { host: "aws-us-east-1.entire.io" });
    expect(repoFindings([other, other], HOST)).toEqual({
      kind: "elsewhere",
      hosts: ["aws-us-east-1.entire.io"],
    });
    expect(repoFindings([repo("et/a/b"), repo("et/a/c", { permission: "read" })], HOST)).toEqual({
      kind: "readonly",
      slugs: ["et/a/c"],
    });
    expect(repoFindings([repo("et/a/b"), other], ` ${HOST.toUpperCase()} `)).toEqual({
      kind: "ok",
    });
  });
});

describe("commands", () => {
  it("fills in names, but never pastes anything a shell would interpret", () => {
    expect(setupCommands("acme", "web")[1]).toBe(
      "entire service-account grant et/acme/shepherd --repo web --role writer",
    );
    for (const bad of ["", "a b", "a;rm", "$(id)", "--help"]) {
      expect(setupCommands(bad, bad)[1]).toBe(
        "entire service-account grant et/PROJECT/shepherd --repo REPO --role writer",
      );
    }
    expect(renewCommands("01ABC")[0]).toContain("secret create svc_01ABC ");
  });
});
