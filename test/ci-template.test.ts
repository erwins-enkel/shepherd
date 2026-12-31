// The CI template, rendered with the very commands the bootstrap directive prints, against the
// readiness code that will later judge the new project.
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_TEMPLATE_DIR, ciTemplateCommands, withSuite } from "../src/ci-template";
import { PR_SUPERSEDE_CONCURRENCY, scanEcosystem } from "../src/readiness";
import { deriveRequiredChecks } from "../src/readiness-forge-core";
import { cancelsOlderPrRun } from "../src/readiness-supersede";

const root = mkdtempSync(join(tmpdir(), "ci-template-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function render(opts: { db: boolean; branch?: string }) {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  writeFileSync(join(dir, "CLAUDE.md"), "# App\n");
  execFileSync("sh", ["-ec", ciTemplateCommands(opts).join("\n")], { cwd: dir });
  const read = (p: string) => readFileSync(join(dir, p), "utf8");
  return { dir, read, ci: read(".github/workflows/ci.yml") };
}

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: any };
type Job = Record<string, unknown> & { steps: Step[] };
const parse = (text: string) =>
  Bun.YAML.parse(text) as { jobs: Record<string, Job> } & Record<string, any>;

const VARIANTS = [
  ["no database", { db: false }],
  ["database", { db: true }],
] as const;

test.each(VARIANTS)("%s: passes pr_supersede and requires exactly the gates", (_name, opts) => {
  const { ci } = render(opts);
  expect(cancelsOlderPrRun(ci)).toBe(true);
  expect(deriveRequiredChecks([ci], "main")).toEqual(["quality"]);
  const suite = withSuite(ci);
  expect(cancelsOlderPrRun(suite)).toBe(true);
  expect(deriveRequiredChecks([suite], "main")).toEqual(["quality", "suite"]);
});

test.each(VARIANTS)(
  "%s: every job has a timeout, no job gets a secret or write access",
  (_n, opts) => {
    const { ci, read } = render(opts);
    for (const text of [ci, withSuite(ci), read(".github/workflows/vuln-scan.yml")]) {
      const wf = parse(text);
      expect(text).not.toMatch(/secrets\.|: write/);
      expect(wf.permissions).toEqual({ contents: "read" });
      for (const [id, job] of Object.entries(wf.jobs))
        expect(`${id}: ${typeof job["timeout-minutes"]}`).toBe(`${id}: number`);
    }
  },
);

test("the database lines are kept or dropped as a whole", () => {
  const without = render({ db: false }).ci;
  const withDb = render({ db: true }).ci;
  for (const ci of [without, withDb]) expect(ci).not.toContain("#db#");
  expect(without).not.toMatch(/postgres|DATABASE_URL|migrate/i);
  const { quality } = parse(withDb).jobs;
  expect(quality).toHaveProperty("services.postgres.image");
  expect(quality).toHaveProperty("env.DATABASE_URL");
});

test("the concurrency block is the one readiness prescribes", () => {
  expect(render({ db: false }).ci).toContain(`\n${PR_SUPERSEDE_CONCURRENCY.join("\n")}\n`);
});

test("another default branch replaces main in the trigger", () => {
  const { ci } = render({ db: false, branch: "release/next" });
  expect(parse(ci).on.push.branches).toEqual(["release/next"]);
  expect(parse(render({ db: false, branch: "main" }).ci).on.push.branches).toEqual(["main"]);
});

test("scripts are copied byte for byte and the rule is appended to CLAUDE.md", () => {
  const { read } = render({ db: false });
  const source = (f: string) => readFileSync(join(CI_TEMPLATE_DIR, f), "utf8");
  expect(read("scripts/ci-plan.sh")).toBe(source("ci-plan.sh"));
  expect(read(".github/workflows/vuln-scan.yml")).toBe(source("vuln-scan.yml"));
  expect(read("CLAUDE.md")).toBe(`# App\n${source("claude-md.md")}`);
});

test("the workflow and the script agree on names and ages", () => {
  const { ci, read } = render({ db: false });
  const { steps } = parse(ci).jobs.quality!;
  const plan = steps.find((s) => s.id === "plan")!;
  expect(plan.run).toContain("scripts/ci-plan.sh quality ");
  expect(plan).toHaveProperty("continue-on-error", true);
  // Pull request code never sees the token.
  expect(plan).toHaveProperty(
    "env.GH_TOKEN",
    "${{ github.event_name == 'push' && github.token || '' }}",
  );
  const record = steps.at(-1)!;
  expect(record.with.name).toBe("tested-tree-${{ steps.plan.outputs.tree }}");
  // Only a positive "run" records: a crashed plan or a docs-only pull request leaves nothing.
  expect(record.if).toBe(
    "github.event_name == 'pull_request' && steps.plan.outputs.tests == 'run'",
  );
  const days = /^MAX_AGE_DAYS=(\d+)$/m.exec(read("scripts/ci-plan.sh"))![1];
  expect(record.with["retention-days"]).toBe(Number(days));
});

test("every step after the plan can only be skipped by the plan, and placeholders fail", () => {
  const { steps } = parse(render({ db: true }).ci).jobs.quality!;
  for (const s of steps.slice(2))
    expect(s.if).toMatch(/steps\.plan\.outputs\.(static|tests) (!= 'skip'|== 'run')$/);
  const todo = steps.filter((s) => s.name?.startsWith("TODO"));
  expect(todo.length).toBe(4);
  for (const s of todo) expect(s.run).toBe("exit 1");
});

test("the suite gate accepts a skip only when quality succeeded and said so", () => {
  const gate = parse(withSuite(render({ db: false }).ci)).jobs.suite!;
  expect(gate.if).toBe("always()");
  const passes = (RESULT: string, QUALITY: string, TESTS: string) =>
    Bun.spawnSync(["bash", "-e", "-c", gate.steps[0]!.run!], { env: { RESULT, QUALITY, TESTS } })
      .exitCode === 0;
  const green: string[] = [];
  for (const result of ["success", "failure", "cancelled", "skipped", ""])
    for (const quality of ["success", "failure", "cancelled", "skipped"])
      for (const tests of ["run", "skip", ""])
        if (result !== "success" && passes(result, quality, tests))
          green.push(`${result} ${quality} ${tests}`);
  expect(green).toEqual(["skipped success skip"]);
  expect(passes("success", "success", "run")).toBe(true);
});

test("a project with the template passes the ci and vulnerability-scan checks", async () => {
  const { dir } = render({ db: false });
  writeFileSync(join(dir, "package.json"), '{"name":"app"}');
  const { checks } = await scanEcosystem(dir);
  for (const id of ["ci", "dependency_vuln_scan"])
    expect(checks.find((c) => c.id === id)).toMatchObject({ present: true });
});
