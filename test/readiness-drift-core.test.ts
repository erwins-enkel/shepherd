import { describe, expect, test } from "bun:test";
import {
  admitsLine,
  claudeMdPins,
  compareLine,
  dependabotBumps,
  dependabotMajorHolds,
  driftRows,
  lowestLine,
  parseCargoToml,
  parsePackageJson,
  parsePyprojectToml,
  pep440Range,
  renderUpgradeStory,
  resolverState,
  trackedDeclared,
  trackedKeys,
  UPGRADE_STORY_MARKER,
  parsePackageSwift,
} from "../src/readiness-drift-core";
import { DEFAULT_HOUSE_STACK, renderHouseStackRules } from "../src/house-stack";

describe("lowestLine", () => {
  test.each([
    ["^2.70.0", "2"],
    ["~2", "2"],
    ["2.x", "2"],
    [">= 2.1 <4", "2"],
    ["^1.0.0 || ^2.0.0", "1"],
    ["1.2.3 - 2.3.4", "1"],
    ["v3.0.1", "3"],
    ["^0.4.1", "0.4"],
    ["0.x", "0.0"],
    ["=1.0.3", "1"],
    [">=1.2, <2", "1"],
  ])("%s → %s", (range, line) => expect(lowestLine(range)).toBe(line));

  test.each(["*", "latest", "workspace:^1", "file:../x", "github:a/b", "npm:foo@^2", "<4", ""])(
    "%s → null",
    (range) => expect(lowestLine(range)).toBeNull(),
  );
});

describe("admitsLine", () => {
  test.each([
    ["^8.57.0 || ^9.0.0", "9"],
    [">=5", "7"],
    ["> 4", "5"],
    [">=1.2, <3.1", "3"],
    ["<=3 >=2", "3"],
    ["1.2.3 - 3.0.0", "3"],
    ["^3.0.0", "3"],
    ["3.x", "3"],
    ["~0.4.1", "0.4"],
    ["0.x", "0.7"],
  ])("%s admits %s", (range, target) => expect(admitsLine(range, target)).toBe(true));

  test.each([
    ["^8.57.0", "9"],
    ["~2", "3"],
    [">=5 <9", "9"],
    [">=5 <9.0.0", "9"],
    ["1.2.3 - 2.9.0", "3"],
    ["^0.4.1", "0.5"],
    ["^4", "3"],
  ])("%s does not admit %s", (range, target) => expect(admitsLine(range, target)).toBe(false));
});

describe("compareLine", () => {
  test("majors and 0.x minors", () => {
    expect(compareLine("2", "3")).toBeLessThan(0);
    expect(compareLine("3", "3")).toBe(0);
    expect(compareLine("0.4", "0.5")).toBeLessThan(0);
    expect(compareLine("0.9", "1")).toBeLessThan(0);
  });
});

describe("parsePackageJson", () => {
  test("all dep sections + packageManager; skips non-version specs", () => {
    const text = JSON.stringify({
      dependencies: { svelte: "^4.2.0", local: "workspace:*" },
      devDependencies: { "@sveltejs/kit": "^2.70.0" },
      peerDependencies: { vite: ">=5" },
      packageManager: "bun@1.2.3+sha256.abc",
    });
    expect(parsePackageJson(text, "ui/package.json")).toEqual([
      { ecosystem: "npm", name: "svelte", line: "4", spec: "^4.2.0", manifest: "ui/package.json" },
      {
        ecosystem: "npm",
        name: "@sveltejs/kit",
        line: "2",
        spec: "^2.70.0",
        manifest: "ui/package.json",
      },
      { ecosystem: "npm", name: "vite", line: "5", spec: ">=5", manifest: "ui/package.json" },
      { ecosystem: "npm", name: "bun", line: "1", spec: "1.2.3", manifest: "ui/package.json" },
    ]);
  });

  test("npm aliases declare the aliased package; unversioned aliases are skipped", () => {
    const text = JSON.stringify({
      devDependencies: {
        "@typescript/native": "npm:typescript@^7.0.2",
        "kit-next": "npm:@sveltejs/kit@^3.1.0",
        bare: "npm:typescript",
        tagged: "npm:typescript@latest",
      },
    });
    expect(parsePackageJson(text, "package.json")).toEqual([
      {
        ecosystem: "npm",
        name: "typescript",
        line: "7",
        spec: "^7.0.2",
        manifest: "package.json",
        aliased: true,
      },
      {
        ecosystem: "npm",
        name: "@sveltejs/kit",
        line: "3",
        spec: "^3.1.0",
        manifest: "package.json",
        aliased: true,
      },
    ]);
  });

  test("invalid JSON → []", () => expect(parsePackageJson("{", "package.json")).toEqual([]));
});

describe("parseCargoToml", () => {
  test("string + table specs, renames, workspace deps; skips path-only", () => {
    const text = `
[dependencies]
serde = "1.0"
tokio = { version = "0.4", features = ["full"] }
local = { path = "../local" }
renamed = { package = "clap", version = "3" }

[dev-dependencies]
insta = "=1.2.0"

[workspace.dependencies]
axum = "0.7"
`;
    expect(parseCargoToml(text, "Cargo.toml").map((d) => `${d.name}@${d.line}`)).toEqual([
      "serde@1",
      "tokio@0.4",
      "clap@3",
      "insta@1",
      "axum@0.7",
    ]);
  });

  test("invalid TOML → []", () => expect(parseCargoToml("[[[", "Cargo.toml")).toEqual([]));
});

describe("claudeMdPins", () => {
  test("reads the format renderHouseStackRules writes", () => {
    const { claudeMd } = renderHouseStackRules({
      ok: true,
      resolvedAt: "2026-10-15T00:00:00.000Z",
      npm: [
        { name: "@sveltejs/kit", version: "3.0.1" },
        { name: "svelte", version: "5.1.0" },
      ],
      crates: [{ name: "serde", version: "1.0.200" }],
      rustToolchain: "1.90.0",
      swift: [{ name: "apple/swift-nio", version: "2.70.1" }],
      swiftToolchain: "6.4.2",
      pypi: [
        { name: "pytest", version: "9.0.1" },
        { name: "ruff", version: "0.14.3" },
        { name: "Typing_Extensions", version: "4.15.0" },
      ],
      pythonToolchain: "3.14.2",
    });
    expect(claudeMdPins(claudeMd)).toEqual({
      npm: ["@sveltejs/kit", "svelte"],
      crates: ["serde"],
      swift: ["apple/swift-nio"],
      pypi: ["pytest", "ruff", "typing-extensions"],
    });
  });

  test("drops a Swift pin that isn't a github.com package", () => {
    const text = "Use Swift package `https://evil.example/a/b`\nUse Swift package `../x`\n";
    expect(claudeMdPins(text).swift).toEqual([]);
  });
});

describe("trackedDeclared", () => {
  test("keeps tracked packages only, grouped, sorted", () => {
    const tracked = trackedKeys(DEFAULT_HOUSE_STACK, {
      npm: ["zod"],
      crates: [],
      swift: [],
      pypi: [],
    });
    const out = trackedDeclared(
      [
        { ecosystem: "npm", name: "svelte", line: "4", spec: "^4", manifest: "a" },
        { ecosystem: "npm", name: "lodash", line: "4", spec: "^4", manifest: "a" },
        { ecosystem: "npm", name: "zod", line: "3", spec: "^3", manifest: "a" },
        { ecosystem: "npm", name: "svelte", line: "5", spec: "^5", manifest: "b" },
      ],
      tracked,
    );
    expect(out.map((p) => p.name)).toEqual(["svelte", "zod"]);
    expect(out[0]!.declarations).toHaveLength(2);
  });
});

describe("dependabotBumps", () => {
  test("cross-line bumps by tracked name; skips same-line, other kinds, grouped", () => {
    const pr = (number: number, title: string, kind = "dependabot") => ({
      number,
      url: `u${number}`,
      title,
      kind,
    });
    const out = dependabotBumps([
      pr(124, "chore(deps): bump @sveltejs/kit from 2.70.0 to 3.0.1 in /ui"),
      pr(125, "Bump svelte from 5.1.0 to 5.2.0"),
      pr(126, "Bump the npm group across 1 directory with 3 updates"),
      pr(127, "bump vite from 5.0.0 to 6.0.0", "regular"),
    ]);
    expect([...out.keys()]).toEqual(["@sveltejs/kit"]);
    expect(out.get("@sveltejs/kit")).toEqual([
      { number: 124, url: "u124", from: "2.70.0", to: "3.0.1" },
    ]);
  });
});

describe("dependabotMajorHolds", () => {
  const config = (ecosystem: string, ignore: string) =>
    `version: 2\nupdates:\n  - package-ecosystem: "${ecosystem}"\n    directory: "/"\n    ignore:\n${ignore}`;

  test("exact name with semver-major, or with nothing narrowing it, is a hold", () => {
    const major =
      '      - dependency-name: "typescript"\n        update-types: ["version-update:semver-major"]\n';
    const everything = '      - dependency-name: "svelte"\n';
    expect([...dependabotMajorHolds(config("npm", major + everything))]).toEqual([
      "npm:typescript",
      "npm:svelte",
    ]);
  });

  test("semver-major alongside versions still holds", () => {
    const both =
      '      - dependency-name: "typescript"\n        versions: [">=9"]\n        update-types: ["version-update:semver-major"]\n';
    expect([...dependabotMajorHolds(config("npm", both))]).toEqual(["npm:typescript"]);
  });

  test("maps bun → npm and cargo → crates; other ecosystems never hold", () => {
    const entry = '      - dependency-name: "serde"\n';
    expect([...dependabotMajorHolds(config("bun", entry))]).toEqual(["npm:serde"]);
    expect([...dependabotMajorHolds(config("cargo", entry))]).toEqual(["crates:serde"]);
    expect([...dependabotMajorHolds(config("uv", entry))]).toEqual(["pypi:serde"]);
    expect([...dependabotMajorHolds(config("pip", entry))]).toEqual(["pypi:serde"]);
    expect([...dependabotMajorHolds(config("github-actions", entry))]).toEqual([]);
  });

  test("globs, minor-only and versions-only ignores are not holds", () => {
    const entries = [
      '      - dependency-name: "*"\n        update-types: ["version-update:semver-major"]\n',
      '      - dependency-name: "@types/*"\n',
      '      - dependency-name: "typescript"\n        update-types: ["version-update:semver-minor"]\n',
      '      - dependency-name: "typescript"\n        versions: ["7.x"]\n',
      '      - dependency-name: "typescript"\n        update-types: "version-update:semver-minor"\n',
    ].join("");
    expect([...dependabotMajorHolds(config("npm", entries))]).toEqual([]);
  });

  test("malformed or shapeless config → no holds", () => {
    for (const text of [
      "",
      "updates: [",
      "version: 2",
      "updates: nope",
      "updates:\n  - nope",
      'updates:\n  - package-ecosystem: "npm"\n    ignore: nope',
      'updates:\n  - package-ecosystem: "npm"\n    ignore:\n      - nope',
    ]) {
      expect(dependabotMajorHolds(text).size).toBe(0);
    }
  });
});

describe("driftRows", () => {
  const pkgs = trackedDeclared(
    [
      {
        ecosystem: "npm",
        name: "@sveltejs/kit",
        line: "2",
        spec: "^2",
        manifest: "ui/package.json",
      },
      {
        ecosystem: "npm",
        name: "@sveltejs/kit",
        line: "3",
        spec: "^3",
        manifest: "site/package.json",
      },
      { ecosystem: "npm", name: "svelte", line: "5", spec: "^5", manifest: "ui/package.json" },
      { ecosystem: "npm", name: "vite", line: "6", spec: "^6", manifest: "ui/package.json" },
    ],
    trackedKeys(DEFAULT_HOUSE_STACK, { npm: [], crates: [], swift: [], pypi: [] }),
  );

  test("behind / ok / unknown; behind lists lagging manifests", () => {
    const latest = new Map<string, string | null>([
      ["npm:@sveltejs/kit", "3.0.1"],
      ["npm:svelte", "5.3.0"],
      ["npm:vite", null],
    ]);
    const bump = { number: 1, url: "u", from: "2.70.0", to: "3.0.1" };
    const rows = driftRows(pkgs, latest, new Map([["@sveltejs/kit", [bump]]]));
    expect(rows.map((r) => [r.name, r.state, r.installed, r.target])).toEqual([
      ["@sveltejs/kit", "behind", "2", "3"],
      ["svelte", "ok", "5", "5"],
      ["vite", "unknown", "6", null],
    ]);
    expect(rows[0]!.manifests).toEqual(["ui/package.json"]);
    expect(rows[0]!.dependabot).toEqual([bump]);
    expect(resolverState(rows)).toBe("partial");
  });

  test("a declaration ahead of stable (prerelease major) is not behind", () => {
    const pkgs = trackedDeclared(
      [
        {
          ecosystem: "npm",
          name: "@sveltejs/kit",
          line: lowestLine("^3.0.0-next.4")!,
          spec: "^3.0.0-next.4",
          manifest: "package.json",
        },
      ],
      trackedKeys(DEFAULT_HOUSE_STACK, { npm: [], crates: [], swift: [], pypi: [] }),
    );
    const rows = driftRows(pkgs, new Map([["npm:@sveltejs/kit", "2.70.0"]]), new Map());
    expect(rows[0]).toMatchObject({ state: "ok", installed: "3", target: "2" });
  });

  test("a range already admitting the target line is not behind (peer || / open >=)", () => {
    const decl = (spec: string, line: string, manifest: string) => ({
      ecosystem: "npm" as const,
      name: "vite",
      line,
      spec,
      manifest,
    });
    const tracked = trackedKeys(DEFAULT_HOUSE_STACK, { npm: [], crates: [], swift: [], pypi: [] });
    const latest = new Map([["npm:vite", "9.1.0"]]);
    const peers = trackedDeclared(
      [decl("^8.57.0 || ^9.0.0", "8", "package.json"), decl("^9", "9", "package.json")],
      tracked,
    );
    expect(driftRows(peers, latest, new Map())[0]).toMatchObject({ state: "ok" });
    const open = trackedDeclared([decl(">=5", "5", "package.json")], tracked);
    expect(driftRows(open, latest, new Map())[0]).toMatchObject({ state: "ok" });
    const capped = trackedDeclared(
      [decl(">=5 <9", "5", "a/package.json"), decl("^8 || ^9", "8", "b/package.json")],
      tracked,
    );
    expect(driftRows(capped, latest, new Map())[0]).toMatchObject({
      state: "behind",
      installed: "5",
      manifests: ["a/package.json"],
    });
  });

  describe("intentional holds", () => {
    const tracked = trackedKeys(DEFAULT_HOUSE_STACK, {
      npm: ["typescript"],
      crates: [],
      swift: [],
      pypi: [],
    });
    const manifest = (deps: Record<string, string>, path = "package.json") =>
      parsePackageJson(JSON.stringify({ devDependencies: deps }), path);
    const bridge = { typescript: "~6.0.3", "@typescript/native": "npm:typescript@^7.0.2" };
    const rowFor = (
      declared: ReturnType<typeof parsePackageJson>,
      version: string,
      holds?: Set<string>,
    ) =>
      driftRows(
        trackedDeclared(declared, tracked),
        new Map([["npm:typescript", version]]),
        new Map(),
        holds,
      )[0]!;

    test("alias on the target line holds the lagging sibling", () => {
      expect(rowFor(manifest(bridge), "7.0.2")).toMatchObject({
        state: "held",
        hold: "alias",
        installed: "6",
        target: "7",
        manifests: ["package.json"],
      });
    });

    test("a lagging alias beside a current direct declaration is held too", () => {
      const legacy = { typescript: "^7.0.0", "ts-legacy": "npm:typescript@^5.0.0" };
      expect(rowFor(manifest(legacy), "7.0.2")).toMatchObject({
        state: "held",
        hold: "alias",
        installed: "5",
      });
    });

    test("an alias on the target line holds every lagging sibling", () => {
      const both = { ...bridge, "ts-legacy": "npm:typescript@^5.0.0" };
      expect(rowFor(manifest(both), "7.0.2")).toMatchObject({
        state: "held",
        hold: "alias",
        installed: "5",
      });
    });

    test("a lagging alias holds only itself: a direct lagging sibling stays behind", () => {
      const declared = parsePackageJson(
        JSON.stringify({
          peerDependencies: { typescript: ">=5" },
          devDependencies: { typescript: "~6.0.3", "ts-legacy": "npm:typescript@^5.0.0" },
        }),
        "package.json",
      );
      expect(rowFor(declared, "7.0.2")).toMatchObject({
        state: "behind",
        hold: null,
        installed: "6",
        manifests: ["package.json"],
      });
    });

    test("an alias below the target holds nothing", () => {
      expect(rowFor(manifest(bridge), "8.0.0")).toMatchObject({
        state: "behind",
        hold: null,
        installed: "6",
      });
    });

    test("a lone lagging alias is behind", () => {
      const lone = { "ts-old": "npm:typescript@^6.0.0" };
      expect(rowFor(manifest(lone), "7.0.2")).toMatchObject({ state: "behind", installed: "6" });
    });

    test("an alias only holds its own manifest", () => {
      const declared = [
        ...manifest(bridge, "a/package.json"),
        ...manifest({ typescript: "^5.0.0" }, "b/package.json"),
      ];
      expect(rowFor(declared, "7.0.2")).toMatchObject({
        state: "behind",
        hold: null,
        installed: "5",
        manifests: ["b/package.json"],
      });
    });

    test("a current direct sibling without an alias holds nothing", () => {
      const declared = [
        ...parsePackageJson(
          JSON.stringify({
            peerDependencies: { typescript: "^6.0.0" },
            devDependencies: { typescript: "^7.0.0" },
          }),
          "package.json",
        ),
      ];
      expect(rowFor(declared, "7.0.2")).toMatchObject({ state: "behind", hold: null });
    });

    test("a Dependabot major hold covers every lagging declaration", () => {
      const declared = [
        ...manifest({ typescript: "~6.0.3" }, "a/package.json"),
        ...manifest({ typescript: "^5.0.0" }, "b/package.json"),
      ];
      const row = rowFor(declared, "7.0.2", new Set(["npm:typescript"]));
      expect(row).toMatchObject({ state: "held", hold: "dependabot", installed: "5" });
      expect(row.manifests).toEqual(["a/package.json", "b/package.json"]);
    });

    test("alias wins as the reason when both signals apply", () => {
      expect(rowFor(manifest(bridge), "7.0.2", new Set(["npm:typescript"]))).toMatchObject({
        state: "held",
        hold: "alias",
      });
    });

    test("alias reason needs every lagging declaration alias-held", () => {
      const declared = [
        ...manifest(bridge, "a/package.json"),
        ...manifest({ typescript: "^5.0.0" }, "b/package.json"),
      ];
      expect(rowFor(declared, "7.0.2", new Set(["npm:typescript"]))).toMatchObject({
        state: "held",
        hold: "dependabot",
      });
    });

    test("a current or unknown package never reports a hold", () => {
      const holds = new Set(["npm:typescript"]);
      expect(rowFor(manifest({ typescript: "^7.0.0" }), "7.0.2", holds)).toMatchObject({
        state: "ok",
        hold: null,
      });
      const unknown = driftRows(
        trackedDeclared(manifest(bridge), tracked),
        new Map(),
        new Map(),
        holds,
      )[0];
      expect(unknown).toMatchObject({ state: "unknown", hold: null });
    });

    test("held never counts as unknown for the resolver", () => {
      expect(resolverState([rowFor(manifest(bridge), "7.0.2")])).toBe("ok");
    });
  });

  test("all lookups failed → offline, nothing behind", () => {
    const rows = driftRows(pkgs, new Map(), new Map());
    expect(rows.every((r) => r.state === "unknown")).toBe(true);
    expect(resolverState(rows)).toBe("offline");
    expect(resolverState([])).toBe("none");
  });
});

describe("renderUpgradeStory", () => {
  test("title, packages, epic branches, marker", () => {
    const row = {
      ecosystem: "npm" as const,
      name: "@sveltejs/kit",
      installed: "2",
      latest: "3.0.1",
      target: "3",
      state: "behind" as const,
      manifests: ["package.json"],
      hold: null,
      dependabot: [{ number: 124, url: "u", from: "2.70.0", to: "3.0.1" }],
    };
    const { title, body } = renderUpgradeStory([row], ["epic/7-foo"]);
    expect(title).toBe("Upgrade framework majors: @sveltejs/kit 2 → 3");
    expect(body).toContain(
      "`@sveltejs/kit` (npm): 2 → 3 (latest 3.0.1) in `package.json` (Dependabot #124)",
    );
    expect(body).toContain("- `epic/7-foo`");
    expect(body).toContain(UPGRADE_STORY_MARKER);
    const many = renderUpgradeStory([row, row, row, row], []);
    expect(many.title.endsWith(", …")).toBe(true);
    expect(many.body).not.toContain("epic branches");
  });
});

describe("parsePackageSwift", () => {
  const url = "https://github.com/acme/kit";
  test.each([
    [`from: "1.2.3"`, ">=1.2.3 <2.0.0", "1"],
    [`.upToNextMajor(from: "1.2.3")`, ">=1.2.3 <2.0.0", "1"],
    [`from: "0.18.2"`, ">=0.18.2 <1.0.0", "0.18"],
    [`.upToNextMinor(from: "1.2.3")`, ">=1.2.3 <1.3.0", "1"],
    [`exact: "1.2.3"`, "=1.2.3", "1"],
    [`.exact("0.18.2")`, "=0.18.2", "0.18"],
    [`"1.0.0"..<"2.0.0"`, ">=1.0.0 <2.0.0", "1"],
    [`"1.0.0"..."2.5.0"`, ">=1.0.0 <=2.5.0", "1"],
  ])("%s → %s", (requirement, spec, line) => {
    expect(parsePackageSwift(`.package(url: "${url}", ${requirement})`, "Package.swift")).toEqual([
      { ecosystem: "swift", name: "acme/kit", line, spec, manifest: "Package.swift" },
    ]);
  });

  test("skips what names no github.com version, and comments", () => {
    const text = `
      // .package(url: "${url}/commented", from: "1.0.0"),
      /* .package(url: "${url}/block", from: "1.0.0"), */
      .package(path: "../local"),
      .package(url: "${url}", branch: "main"),
      .package(url: "${url}", revision: "abc"),
      .package(url: "https://gitlab.com/a/b", from: "1.0.0"),
      .package(url: "http://github.com/a/insecure", from: "1.0.0"),
      .package(url: "git@github.com:a/b.git", from: "1.0.0"),
    `;
    expect(parsePackageSwift(text, "Package.swift")).toEqual([]);
  });

  test("reads a multi-line call with traits, and normalizes the name", () => {
    const text = `
      dependencies: [
        .package(
          url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.2",
          traits: [.trait(name: "Diarizer", condition: .when(traits: ["x"]))]),
        .package(url: "https://github.com/ml-explore/mlx-swift-lm", from: "3.32.3"),
      ],
      targets: [.target(name: "A", dependencies: [.product(name: "B", package: "b")])]
    `;
    expect(parsePackageSwift(text, "P").map((d) => d.name)).toEqual([
      "fluidinference/fluidaudio",
      "ml-explore/mlx-swift-lm",
    ]);
  });

  test("block comments are stripped, an unterminated one to the end of the file", () => {
    const pkg = (name: string) => `.package(url: "https://github.com/acme/${name}", from: "1.0.0")`;
    const text = `${pkg("a")} /* ${pkg("b")} */ ${pkg("c")} /* ${pkg("d")}`;
    expect(parsePackageSwift(text, "P").map((d) => d.name)).toEqual(["acme/a", "acme/c"]);
  });

  test("a hostile file can't stall the server loop", () => {
    const n = 200_000;
    const hostile = [
      "\n".repeat(n),
      "/* ".repeat(n / 3),
      "/*".repeat(n / 2),
      ".package(" + "a".repeat(n),
      ".package((( ".repeat(n / 12),
      ".package(" + ".package(x)".repeat(n / 11),
      `.package(${'"a" '.repeat(n / 4)})`,
      `.package(${"url: ".repeat(n / 5)})`,
    ];
    for (const text of hostile) {
      const start = performance.now();
      expect(parsePackageSwift(text, "P")).toEqual([]);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  test("a range drives the drift state with SwiftPM's meaning", () => {
    const state = (requirement: string, target: string) =>
      driftRows(
        trackedDeclared(
          parsePackageSwift(`.package(url: "${url}", ${requirement})`, "Package.swift"),
          new Set(["swift:acme/kit"]),
        ),
        new Map([["swift:acme/kit", target]]),
        new Map(),
      )[0]!.state;
    expect(state(`from: "1.2.3"`, "2.0.0")).toBe("behind");
    expect(state(`from: "1.2.3"`, "1.9.0")).toBe("ok");
    // `from:` on 0.x runs to the next major, so a later 0.x line is admitted.
    expect(state(`from: "0.18.0"`, "0.20.0")).toBe("ok");
    expect(state(`exact: "0.18.0"`, "0.20.0")).toBe("behind");
    expect(state(`"1.0.0"..<"3.0.0"`, "2.0.0")).toBe("ok");
  });
});

describe("Dependabot Swift names", () => {
  test("an ignore entry holds the normalized package", () => {
    const config = `
version: 2
updates:
  - package-ecosystem: swift
    directory: /
    ignore:
      - dependency-name: github.com/Acme/Kit
        update-types: ["version-update:semver-major"]
      - dependency-name: acme/other
`;
    expect([...dependabotMajorHolds(config)].sort()).toEqual([
      "swift:acme/kit",
      "swift:acme/other",
    ]);
  });

  test("a bump PR is keyed by owner/repo; npm names stay as they are", () => {
    const pr = (number: number, title: string) => ({ number, url: "u", title, kind: "dependabot" });
    const bumps = dependabotBumps([
      pr(1, "Bump github.com/Acme/Kit from 1.0.0 to 2.0.0"),
      pr(2, "Bump @sveltejs/kit from 2.0.0 to 3.0.0"),
    ]);
    expect([...bumps.keys()]).toEqual(["acme/kit", "@sveltejs/kit"]);
  });
});

describe("pep440Range", () => {
  test.each([
    [">=8.3,<9", ">=8.3 <9", "8", false],
    [">= 8.3, < 9", ">=8.3 <9", "8", false],
    ["~=8.3", ">=8.3 <9", "8", false],
    ["~=0.14.3", ">=0.14.3 <0.15", "0.14", false],
    ["==8.*", ">=8 <9", "8", false],
    ["==8.3.*", ">=8.3 <8.4", "8", false],
    ["==8.3.1", "=8.3.1", "8", false],
    ["===8.3.1", "=8.3.1", "8", false],
    [">=8", ">=8", "8", true],
    ["!=8.1,>=8", ">=8", "8", true],
  ])("%p → %p (line %p, admits 9: %p)", (spec, range, line, admits9) => {
    expect(pep440Range(spec)).toBe(range);
    expect(lowestLine(range)).toBe(line);
    expect(admitsLine(range, line.startsWith("0.") ? "0.15" : "9")).toBe(admits9);
  });

  test.each(["", "<9", "~=8", "2!1.0", ">=8,foo", "@ https://x"])("%p → no line", (spec) => {
    const range = pep440Range(spec);
    expect(range === null || lowestLine(range) === null).toBe(true);
  });
});

describe("parsePyprojectToml", () => {
  const toml = `
[project]
name = "app"
dependencies = [
  "Pytest>=8.3,<9",
  "ruff[fast] ~= 0.14.3 ; python_version >= '3.12'",
  "ty (>=1.0)",
  "requests",
  "vulture @ https://example.com/vulture.tar.gz",
]

[project.optional-dependencies]
docs = ["Typing_Extensions==4.*"]

[dependency-groups]
dev = ["prek>=0.2,<0.3", { include-group = "docs" }]
`;

  test("project deps, every extra and every group; skips spec-less, URL and include-group", () => {
    expect(
      parsePyprojectToml(toml, "pyproject.toml").map((d) => `${d.name}@${d.line}:${d.spec}`),
    ).toEqual([
      "pytest@8:>=8.3 <9",
      "ruff@0.14:>=0.14.3 <0.15",
      "ty@1:>=1.0",
      "typing-extensions@4:>=4 <5",
      "prek@0.2:>=0.2 <0.3",
    ]);
    expect(parsePyprojectToml(toml, "py/pyproject.toml")[0]).toMatchObject({
      ecosystem: "pypi",
      manifest: "py/pyproject.toml",
    });
  });

  test("a hostile requirement can't stall the server loop", () => {
    const n = 200_000;
    for (const req of [
      "a".repeat(n) + "!",
      "a" + "-a".repeat(n / 2) + "@",
      "x>=" + "1.".repeat(n / 2) + "1x!",
      "x>=" + "1.".repeat(n / 2) + "1.post" + "1".repeat(n) + "!",
      "x>=1" + "a".repeat(n) + "!",
      "x" + ",>=1".repeat(n / 4),
      "x[" + "[".repeat(n),
    ]) {
      const start = performance.now();
      parsePyprojectToml(`[project]\ndependencies = [${JSON.stringify(req)}]`, "p");
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  test("invalid or shapeless TOML → []", () => {
    expect(parsePyprojectToml("[[[", "pyproject.toml")).toEqual([]);
    expect(parsePyprojectToml('[project]\ndependencies = "x"', "pyproject.toml")).toEqual([]);
  });

  test("tracked through the normalized name and House Stack default", () => {
    const tracked = trackedKeys(DEFAULT_HOUSE_STACK, {
      npm: [],
      crates: [],
      swift: [],
      pypi: ["typing-extensions"],
    });
    expect(
      trackedDeclared(parsePyprojectToml(toml, "pyproject.toml"), tracked).map((p) => p.name),
    ).toEqual(["prek", "pytest", "ruff", "ty", "typing-extensions"]);
  });
});
