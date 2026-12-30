import { describe, expect, test } from "bun:test";
import { deriveRequiredChecks, forgeChecks, isForgeCheckId } from "../src/readiness-forge-core";
import type { RepoForgeSettings } from "../src/forge/types";
import type { WorkflowFile } from "../src/readiness-forge-core";

const OK: RepoForgeSettings = {
  defaultBranch: "main",
  mergeMethods: { merge: false, squash: true, rebase: false },
  autoMergeAllowed: true,
  deleteBranchOnMerge: true,
  requiredChecks: ["ci"],
  requiredCheckSources: [{ context: "ci", appId: 15368 }],
  bypassActors: [],
  dismissStaleReviews: true,
  environments: [],
  labelExists: true,
  canAdminister: true,
  canPush: true,
  planLimited: false,
};

const byId = (s: RepoForgeSettings, derived: string[] = [], workflows: WorkflowFile[] = []) =>
  Object.fromEntries(
    forgeChecks(s, { mergeMethod: "squash", derivedChecks: derived, workflows }).map((c) => [
      c.id,
      c,
    ]),
  );

describe("deriveRequiredChecks", () => {
  test("PR-triggered jobs by name or id; skips matrix, templated, reusable and push-only", () => {
    const ci = `
on: [push, pull_request]
jobs:
  lint: {runs-on: ubuntu-latest}
  test:
    name: Unit tests
    runs-on: ubuntu-latest
  matrix:
    strategy: {matrix: {os: [a, b]}}
  templ:
    name: "build \${{ matrix.x }}"
  reuse:
    uses: ./.github/workflows/x.yml
`;
    const deploy = "on:\n  push:\n    branches: [main]\njobs:\n  deploy: {runs-on: x}\n";
    const target = "on:\n  pull_request_target: {}\njobs:\n  label: {}\n";
    expect(deriveRequiredChecks([ci, deploy, target, ": : not yaml ["], "main")).toEqual([
      "Unit tests",
      "label",
      "lint",
    ]);
  });

  test("skips PR triggers that don't run on every PR", () => {
    const wf = (trigger: string) => `on:\n  pull_request:\n${trigger}jobs:\n  ci: {}\n`;
    for (const filter of [
      "    paths: [native/**]\n",
      "    paths-ignore: [docs/**]\n",
      "    branches: [release]\n",
      "    branches-ignore: [main]\n",
      "    branches-ignore: ['**']\n",
      "    branches: ['**', '!main']\n",
      "    types: [labeled]\n",
      "    types: [opened]\n",
    ])
      expect(deriveRequiredChecks([wf(filter)], "main")).toEqual([]);
    expect(
      deriveRequiredChecks([wf("    types: [opened, synchronize, reopened]\n")], "main"),
    ).toEqual(["ci"]);
    expect(deriveRequiredChecks([wf("")], "main")).toEqual(["ci"]);
    // Branch filters are matched against the default branch (the only base the ruleset gates).
    for (const kept of [
      "    branches: [main]\n",
      '    branches: [main, "epic/**"]\n',
      "    branches: ['ma*']\n",
      "    branches-ignore: [release]\n",
      "    branches-ignore: ['release/*']\n",
    ])
      expect(deriveRequiredChecks([wf(kept)], "main")).toEqual(["ci"]);
    // One unfiltered PR event is enough.
    const mixed =
      "on:\n  pull_request: {paths: [a/**]}\n  pull_request_target: {}\njobs:\n  ci: {}\n";
    expect(deriveRequiredChecks([mixed], "main")).toEqual(["ci"]);
  });

  test("string trigger and dedupe", () => {
    const a = "on: pull_request\njobs:\n  lint: {}\n";
    expect(deriveRequiredChecks([a, a], "main")).toEqual(["lint"]);
  });

  // Path gate: `changes`/`reuse` decide, small always-running jobs report the required checks.
  const GATED = `
on: {pull_request: null, push: {branches: [main]}}
jobs:
  lint: {}
  reuse: {if: "github.event_name == 'push'"}
  conditional: {if: "needs.changes.outputs.x == 'true'"}
  dependent: {needs: [lint, reuse]}
  transitive: {needs: dependent}
  aggregator: {if: always(), needs: [reuse, dependent]}
  scheduled-report: {if: "always() && github.event_name == 'schedule'", needs: lint}
`;

  test("skips jobs that can be skipped; keeps an always-running aggregator", () => {
    expect(deriveRequiredChecks([GATED], "main")).toEqual(["aggregator", "lint"]);
  });

  test("drops a context that another workflow reports from a skippable job", () => {
    const other = "on: push\njobs:\n  lint: {if: github.actor == 'x'}\n";
    expect(deriveRequiredChecks([GATED, other], "main")).toEqual(["aggregator"]);
  });

  test("requiring the derived checks never trips the hardening check", () => {
    const derived = deriveRequiredChecks([GATED], "main");
    const checks = forgeChecks(
      { ...OK, requiredChecks: derived },
      {
        mergeMethod: "squash",
        derivedChecks: derived,
        workflows: [{ file: "ci.yml", text: GATED }],
      },
    );
    expect(checks.find((c) => c.id === "required_check_unconditional")?.state).toBe("ok");
  });
});

// #4741: GitHub skips a job when any job up its `needs` chain fails, and counts it as passed.
describe("jobs skipped by a failed dependency", () => {
  const pr = (jobs: string) => `on: pull_request\njobs:\n${jobs}`;
  const MATRIX = "  lint: {strategy: {matrix: {os: [a, b]}}}\n";
  const REUSABLE = "  call: {uses: ./.github/workflows/x.yml}\n";

  const SUGGESTED: [string, string[], string[]][] = [
    ["matrix need", [pr(`${MATRIX}  test: {needs: lint}\n`)], []],
    ["reusable-workflow need", [pr(`${REUSABLE}  test: {needs: [call]}\n`)], []],
    ["transitive need", [pr(`${MATRIX}  build: {needs: lint}\n  test: {needs: build}\n`)], []],
    [
      "all needs suggested",
      [pr("  lint: {}\n  build: {needs: lint}\n  test: {needs: [lint, build]}\n")],
      ["build", "lint", "test"],
    ],
    [
      "always-running aggregator stays, a job behind it doesn't",
      [
        pr(
          `${MATRIX}  gate: {if: always(), needs: lint}\n` +
            `  gate2: {if: "\${{ !cancelled() }}", needs: lint}\n  deploy: {needs: gate}\n`,
        ),
      ],
      ["gate", "gate2"],
    ],
    [
      "if: true keeps the implicit success()",
      [pr(`${MATRIX}  test: {if: true, needs: lint}\n`)],
      [],
    ],
    [
      "templated matrix name",
      [
        pr(
          '  other: {}\n  lint: {name: "${{ matrix.n }}", strategy: {matrix: {n: [a]}}}\n' +
            "  test: {needs: lint}\n",
        ),
      ],
      ["other"],
    ],
    [
      "same-named job in a release workflow",
      [pr("  build: {}\n"), `on: {push: {tags: ["v*"]}}\njobs:\n${MATRIX}  build: {needs: lint}\n`],
      ["build"],
    ],
    [
      "same-named job in another PR workflow",
      [pr("  test: {}\n  e2e: {needs: test}\n"), pr(`${MATRIX}  test: {needs: lint}\n`)],
      [],
    ],
    ["needs cycle", [pr("  a: {needs: b}\n  b: {needs: a}\n")], ["a", "b"]],
  ];

  const unconditional = (texts: string[], requiredChecks: string[]) =>
    byId(
      { ...OK, requiredChecks },
      [],
      texts.map((text, i) => ({ file: `${i}.yml`, text })),
    ).required_check_unconditional;

  test.each(SUGGESTED)("suggestion: %s", (_name, texts, expected) => {
    const derived = deriveRequiredChecks(texts, "main");
    expect(derived).toEqual(expected);
    // Requiring exactly the suggestion never trips the hardening check.
    expect(unconditional(texts, derived)).toMatchObject({ state: "ok", current: [] });
  });

  const PLAIN = pr("  lint: {}\n  test: {needs: lint}\n");
  const CELLS = pr(`${MATRIX}  test: {needs: lint}\n`);
  const CALLED = pr(`${REUSABLE}  test: {needs: call}\n`);
  const NAMED = pr(
    '  lint: {name: "Lint ${{ matrix.n }}", strategy: {matrix: {n: [a]}}}\n  test: {needs: lint}\n',
  );
  const HARDENING: [string, string, string[], string[]][] = [
    ["plain need not required", PLAIN, ["test"], ["test"]],
    ["plain need required", PLAIN, ["test", "lint"], []],
    ["matrix need, no cell required", CELLS, ["test"], ["test"]],
    ["matrix need, a cell required", CELLS, ["test", "lint (a)"], []],
    ["matrix need, lookalike required", CELLS, ["test", "lint-docs"], ["test"]],
    ["reusable need, callee required", CALLED, ["test", "call / job"], []],
    ["reusable need, callee not required", CALLED, ["test"], ["test"]],
    ["templated need, cell required", NAMED, ["test", "Lint a"], []],
    ["templated need, no cell required", NAMED, ["test"], ["test"]],
    ["aggregator", pr(`${MATRIX}  gate: {if: always(), needs: lint}\n`), ["gate"], []],
  ];

  test.each(HARDENING)("hardening: %s", (_name, text, required, current) => {
    expect(unconditional([text], required)).toMatchObject({
      state: current.length ? "hint" : "ok",
      current,
    });
  });
});

describe("forgeChecks", () => {
  test("all ok", () => {
    expect(
      forgeChecks(OK, { mergeMethod: "squash", derivedChecks: [], workflows: [] }).map(
        (c) => `${c.group}:${c.state}`,
      ),
    ).toEqual([...Array(5).fill("settings:ok"), ...Array(7).fill("hardening:ok")]);
  });

  test("mismatches with admin → fix with current/target", () => {
    const c = byId(
      {
        ...OK,
        mergeMethods: { merge: true, squash: false, rebase: true },
        autoMergeAllowed: false,
        deleteBranchOnMerge: false,
        requiredChecks: [],
        labelExists: false,
      },
      ["lint"],
    );
    // The fix turns the configured method on and leaves the others as the operator set them.
    expect(c.merge_methods).toEqual({
      id: "merge_methods",
      group: "settings",
      state: "fix",
      current: ["merge", "rebase"],
      target: ["merge", "squash", "rebase"],
    });
    expect(c.auto_merge!.state).toBe("fix");
    expect(c.delete_branch_on_merge!.state).toBe("fix");
    expect(c.required_checks).toMatchObject({ state: "fix", current: [], target: ["lint"] });
    expect(c.auto_label!.state).toBe("fix");
  });

  test("other methods allowed beside the configured one → ok (the Merge ▾ menu offers them)", () => {
    expect(
      byId({ ...OK, mergeMethods: { merge: true, squash: true, rebase: true } }).merge_methods,
    ).toEqual({
      id: "merge_methods",
      group: "settings",
      state: "ok",
      current: ["merge", "squash", "rebase"],
      target: ["merge", "squash", "rebase"],
    });
  });

  test("no admin → hints; push still allows label fix", () => {
    const c = byId(
      {
        ...OK,
        mergeMethods: { merge: true, squash: false, rebase: false },
        autoMergeAllowed: false,
        deleteBranchOnMerge: false,
        requiredChecks: [],
        labelExists: false,
        canAdminister: false,
      },
      ["lint"],
    );
    for (const id of ["merge_methods", "auto_merge", "delete_branch_on_merge", "required_checks"])
      expect(c[id]).toMatchObject({ state: "hint", reason: "no_admin" });
    expect(c.auto_label!.state).toBe("fix");
    expect(byId({ ...OK, labelExists: false, canPush: false }).auto_label).toMatchObject({
      state: "hint",
      reason: "no_push",
    });
  });

  test("plan-limited → auto-merge and required checks hint plan, no Apply", () => {
    const c = byId({ ...OK, autoMergeAllowed: false, requiredChecks: null, planLimited: true }, [
      "lint",
    ]);
    expect(c.auto_merge).toEqual({
      id: "auto_merge",
      group: "settings",
      state: "hint",
      current: false,
      target: true,
      reason: "plan",
    });
    expect(c.required_checks).toEqual({
      id: "required_checks",
      group: "settings",
      state: "hint",
      current: [],
      target: ["lint"],
      reason: "plan",
    });
    expect(c.merge_methods!.state).toBe("ok");
  });

  test("no CI → required checks hint no_ci", () => {
    expect(byId({ ...OK, requiredChecks: [] }, []).required_checks).toMatchObject({
      state: "hint",
      reason: "no_ci",
    });
  });

  test("PR workflows without a job safe to require → no_stable_job, no fix", () => {
    const required = (text: string, requiredChecks: string[] = []) =>
      forgeChecks(
        { ...OK, requiredChecks },
        {
          mergeMethod: "squash",
          derivedChecks: deriveRequiredChecks([text], "main"),
          workflows: [{ file: "ci.yml", text }],
        },
      ).find((c) => c.id === "required_checks");
    const skippable = "on: pull_request\njobs:\n  t: {if: github.actor == 'x'}\n";
    expect(required(skippable)).toMatchObject({
      state: "hint",
      target: [],
      reason: "no_stable_job",
    });
    expect(required("on: push\njobs:\n  t: {}\n")).toMatchObject({ reason: "no_ci" });
    // Already has required checks: untouched.
    expect(required(skippable, ["t"])).toMatchObject({ state: "ok", current: ["t"] });
  });

  test("withheld fields → unknown", () => {
    const c = byId({
      ...OK,
      mergeMethods: null,
      autoMergeAllowed: null,
      deleteBranchOnMerge: null,
      requiredChecks: null,
    });
    for (const id of ["merge_methods", "auto_merge", "delete_branch_on_merge", "required_checks"])
      expect(c[id]!.state).toBe("unknown");
  });

  test("isForgeCheckId", () => {
    expect(isForgeCheckId("auto_label")).toBe(true);
    expect(isForgeCheckId("nope")).toBe(false);
  });
});

const wf = (file: string, text: string): WorkflowFile => ({ file, text });

describe("forgeChecks hardening (#4595)", () => {
  const HARDENING = [
    "required_check_jobs",
    "required_check_app",
    "required_check_unconditional",
    "bypass_empty",
    "dismiss_stale_reviews",
    "deploy_environment",
  ];

  test("withheld or failed reads → unknown, never ok", () => {
    const c = byId(
      {
        ...OK,
        requiredChecks: null,
        requiredCheckSources: null,
        bypassActors: null,
        dismissStaleReviews: null,
        environments: null,
      },
      [],
      [
        wf(
          "deploy.yml",
          "on: push\njobs:\n  d: {environment: prod, steps: [{run: '${{ secrets.K }}'}]}\n",
        ),
      ],
    );
    for (const id of HARDENING) expect(c[id]).toMatchObject({ state: "unknown", current: null });
  });

  test("plan-limited → ruleset-backed checks hint plan", () => {
    const c = byId({ ...OK, requiredChecks: null, requiredCheckSources: null, planLimited: true });
    for (const id of HARDENING.slice(0, 5))
      expect(c[id]).toMatchObject({ state: "hint", reason: "plan" });
  });

  test("required check named after a workflow, not a job", () => {
    const ci = wf("ci.yml", "name: CI\non: pull_request\njobs:\n  lint: {}\n");
    const unnamed = wf("x.yml", "on: pull_request\njobs:\n  t: {}\n");
    const same = wf("same.yml", "name: build\non: pull_request\njobs:\n  build: {}\n");
    const c = byId(
      { ...OK, requiredChecks: ["CI", "lint", ".github/workflows/x.yml", "build", "codecov"] },
      [],
      [ci, unnamed, same],
    );
    expect(c.required_check_jobs).toMatchObject({
      group: "hardening",
      state: "hint",
      current: [".github/workflows/x.yml", "CI"],
      target: [],
    });
    expect(byId(OK, [], [ci]).required_check_jobs!.state).toBe("ok");
  });

  test("required checks not pinned to GitHub Actions", () => {
    const ci = wf("ci.yml", "on: pull_request\njobs:\n  lint: {}\n");
    const c = byId(
      {
        ...OK,
        requiredCheckSources: [
          { context: "lint", appId: 15368 },
          { context: "any", appId: null },
          { context: "neg", appId: -1 },
          { context: "codecov/patch", appId: 254 },
        ],
      },
      [],
      [ci],
    );
    expect(c.required_check_app).toMatchObject({ state: "hint", current: ["any", "neg"] });
    // A local job pinned to another app can be spoofed by that app.
    const other = byId({ ...OK, requiredCheckSources: [{ context: "lint", appId: 99 }] }, [], [ci]);
    expect(other.required_check_app).toMatchObject({ state: "hint", current: ["lint"] });
  });

  test("conditional required jobs: if:, needs chain, always() exempt", () => {
    const ci = wf(
      "ci.yml",
      `on: pull_request
jobs:
  changes: {if: "github.actor != 'bot'"}
  test: {needs: changes}
  gate: {needs: [changes, test], if: "\${{ always() }}"}
  mixed: {needs: changes, if: "always() && github.ref == 'x'"}
  plain: {}
  off: {if: false}
`,
    );
    const c = byId(
      { ...OK, requiredChecks: ["changes", "test", "gate", "mixed", "plain", "off", "ext"] },
      [],
      [ci],
    );
    expect(c.required_check_unconditional).toMatchObject({
      state: "hint",
      current: ["changes", "mixed", "off", "test"],
    });
  });

  test("bypass actors listed; empty → ok", () => {
    const c = byId({ ...OK, bypassActors: ["RepositoryRole#5", "enforce_admins"] });
    expect(c.bypass_empty).toMatchObject({
      state: "hint",
      current: ["RepositoryRole#5", "enforce_admins"],
      target: [],
    });
    expect(byId(OK).bypass_empty!.state).toBe("ok");
  });

  test("stale approvals not dismissed → hint", () => {
    expect(byId({ ...OK, dismissStaleReviews: false }).dismiss_stale_reviews).toEqual({
      id: "dismiss_stale_reviews",
      group: "hardening",
      state: "hint",
      current: false,
      target: true,
    });
  });

  test("deploy secrets need an environment restricted to the default branch", () => {
    const job = (name: string, env?: string) =>
      `  ${name}: {${env ? `environment: ${env}, ` : ""}steps: [{run: "\${{ secrets.DEPLOY_KEY }}"}]}\n`;
    const deploy = wf(
      "deploy.yml",
      "on: {push: {branches: [main]}}\njobs:\n" +
        job("bare") +
        job("all", "all") +
        job("prot", "prot") +
        job("main", "main-only") +
        job("other", "other") +
        job("tag", "tagged") +
        job("missing", "ghost") +
        job("tmpl", "'${{ inputs.env }}'") +
        "  token: {steps: [{run: '${{ secrets.GITHUB_TOKEN }}'}]}\n" +
        "  none: {}\n",
    );
    const pr = wf("pr.yml", "on: pull_request\njobs:\n" + job("ci"));
    const c = byId(
      {
        ...OK,
        environments: [
          { name: "all", branchPolicy: "all" },
          { name: "prot", branchPolicy: "protected" },
          { name: "main-only", branchPolicy: [{ name: "main", type: "branch" }] },
          {
            name: "other",
            branchPolicy: [
              { name: "main", type: "branch" },
              { name: "dev", type: "branch" },
            ],
          },
          { name: "tagged", branchPolicy: [{ name: "main", type: "tag" }] },
        ],
      },
      [],
      [deploy, pr],
    );
    expect(c.deploy_environment).toMatchObject({
      state: "hint",
      current: [
        "deploy.yml: all (all)",
        "deploy.yml: bare",
        "deploy.yml: missing (ghost)",
        "deploy.yml: other (other)",
        "deploy.yml: tag (tagged)",
        "deploy.yml: tmpl",
      ],
    });
  });

  test("a workflow-level env secret makes every job a deploy job", () => {
    const deploy = wf(
      "rel.yml",
      "on: workflow_dispatch\nenv:\n  K: ${{ secrets.NPM_TOKEN }}\njobs:\n  a: {}\n  b: {}\n",
    );
    expect(byId(OK, [], [deploy]).deploy_environment).toMatchObject({
      state: "hint",
      current: ["rel.yml: a", "rel.yml: b"],
    });
  });

  test("environments unreadable: env-less offenders still hint", () => {
    const deploy = wf(
      "d.yml",
      "on: push\njobs:\n  a: {steps: [{run: '${{ secrets.X }}'}]}\n  b: {environment: prod, steps: [{run: '${{ secrets.X }}'}]}\n",
    );
    expect(byId({ ...OK, environments: null }, [], [deploy]).deploy_environment).toMatchObject({
      state: "hint",
      current: ["d.yml: a"],
    });
  });

  test("risky triggers referencing secrets warn with file and trigger", () => {
    const comment = wf(
      "bot.yml",
      "on:\n  issue_comment: {types: [created]}\njobs:\n  r: {steps: [{run: '${{ secrets.GITHUB_TOKEN }}'}]}\n",
    );
    const envOnly = wf(
      "target.yml",
      "on: [pull_request_target, issue_comment]\nenv:\n  T: ${{ secrets.API }}\njobs:\n  r: {}\n",
    );
    const inherit = wf(
      "reuse.yml",
      "on: pull_request_target\njobs:\n  call: {uses: ./.github/workflows/x.yml, secrets: inherit}\n",
    );
    const clean = wf("stale.yml", "on:\n  issue_comment: {}\njobs:\n  s: {}\n");
    const push = wf("p.yml", "on: push\njobs:\n  s: {steps: [{run: '${{ secrets.X }}'}]}\n");
    const c = byId(OK, [], [comment, envOnly, inherit, clean, push]);
    expect(c.risky_triggers).toMatchObject({
      group: "hardening",
      state: "hint",
      current: [
        "bot.yml: issue_comment",
        "reuse.yml: pull_request_target",
        "target.yml: issue_comment",
        "target.yml: pull_request_target",
      ],
      target: [],
    });
    expect(byId(OK, [], [clean, push]).risky_triggers!.state).toBe("ok");
  });

  test("hardening checks never offer Apply", () => {
    const c = byId({ ...OK, bypassActors: ["x"], dismissStaleReviews: false, canAdminister: true });
    for (const id of [...HARDENING, "risky_triggers"]) expect(c[id]!.state).not.toBe("fix");
  });
});
