/**
 * #4415: the Python bootstrap's test gate, run for real. Copies an isolated uv project into a temp
 * dir and runs the prescribed `uv run pytest`: exit 0 passes; no collected tests (exit 5) and a
 * failing test (exit 1) are both failures. Without uv the test is skipped locally (visibly) but
 * fails in CI, where `astral-sh/setup-uv` provides it.
 */
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "fixtures/python-pytest");
const uv = Bun.which("uv");
const skip = !uv && !process.env.CI;
if (skip) console.warn("[python-pytest-fixture] uv not installed — skipping the real pytest run");

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** The bootstrap's pass rule: only exit 0 counts. */
async function runPytest(cwd: string): Promise<{ code: number; passed: boolean }> {
  const proc = Bun.spawn(["uv", "run", "pytest", "-q"], {
    cwd,
    env: { ...process.env, UV_NO_CONFIG: "1", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  return { code, passed: code === 0 };
}

function project(): string {
  dir = mkdtempSync(join(tmpdir(), "shepherd-pytest-"));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

test.skipIf(skip)(
  "uv run pytest: passing → 0, no tests → 5, failing test → 1; only 0 passes",
  async () => {
    const cwd = project();
    expect(await runPytest(cwd)).toEqual({ code: 0, passed: true });

    rmSync(join(cwd, "tests/test_passing.py"));
    expect(await runPytest(cwd)).toEqual({ code: 5, passed: false });

    writeFileSync(join(cwd, "tests/test_failing.py"), "def test_fails():\n    assert False\n");
    expect(await runPytest(cwd)).toEqual({ code: 1, passed: false });
  },
  180_000,
);
