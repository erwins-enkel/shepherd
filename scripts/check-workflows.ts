#!/usr/bin/env bun
/**
 * Lint `.github/` with a pinned arbitre (#4712): workflows, composite actions, dependabot.yml. Then
 * the same for the CI template that bootstrap sessions copy (`agent-skills/ci-template/`), rendered.
 *
 * Every finding of the default profile blocks. Accepted findings live in `.github/arbitre.yaml`
 * under `ignores:`, each with a `reason`.
 *
 * The first run downloads the GitHub release archive, checks it against the SHA-256 below and
 * keeps the binary in `node_modules/.cache`; later runs are offline. Fails closed: no binary,
 * no pass. arbitre lints `run:` scripts only when `shellcheck` is on PATH, so CI requires it.
 *
 * To bump: change ARBITRE_VERSION and copy the four hashes from the release's
 * `arbitre_<version>_checksums.txt`, after `gh attestation verify <archive> -R jdx/arbitre`.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CI_TEMPLATE_DIR, ciTemplateCommands, withSuite } from "../src/ci-template";

const ARBITRE_VERSION = "3.2.0";
/** SHA-256 of each release archive, by `<process.platform>-<process.arch>`. */
const ARCHIVES: Record<string, { name: string; sha256: string }> = {
  "linux-x64": {
    name: "linux_amd64",
    sha256: "6773f6aa86ec80d1a613f2b5e27e93ba54100581e36499bdffa4df9325d055f3",
  },
  "linux-arm64": {
    name: "linux_arm64",
    sha256: "3e2674a588bcec47047b0a722b144e0712b04f93f629ad6ee4b0234356c37894",
  },
  "darwin-x64": {
    name: "darwin_amd64",
    sha256: "7ecc7a5ddd94ab933d98d04c0f44cbc09497742201720644562634e39223b437",
  },
  "darwin-arm64": {
    name: "darwin_arm64",
    sha256: "0350a73ab4ee32768699dcdf3d0d89c098061762304cc693d5ae707a78a295d8",
  },
};
const DOWNLOAD_TIMEOUT_MS = 60_000;

export function archiveFor(platform: string, arch: string): { url: string; sha256: string } {
  const archive = ARCHIVES[`${platform}-${arch}`];
  if (!archive) throw new Error(`no pinned arbitre build for ${platform}-${arch}`);
  return {
    url: `https://github.com/jdx/arbitre/releases/download/v${ARBITRE_VERSION}/arbitre_${ARBITRE_VERSION}_${archive.name}.tar.gz`,
    sha256: archive.sha256,
  };
}

/** Verify `archive`, then extract it and move the binary to `bin` in one rename. */
export function installArchive(archive: Uint8Array, sha256: string, bin: string): void {
  const got = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (got !== sha256) throw new Error(`arbitre archive has SHA-256 ${got}, expected ${sha256}`);
  mkdirSync(dirname(bin), { recursive: true });
  const tmp = mkdtempSync(join(dirname(bin), "install-"));
  try {
    writeFileSync(join(tmp, "arbitre.tar.gz"), archive);
    const tar = spawnSync("tar", ["-xzf", "arbitre.tar.gz", "arbitre"], {
      cwd: tmp,
      encoding: "utf8",
    });
    if (tar.status !== 0) {
      throw new Error(`could not extract arbitre: ${tar.stderr || tar.error?.message}`);
    }
    renameSync(join(tmp, "arbitre"), bin);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function ensureArbitre(root: string): Promise<string> {
  const bin = join(root, "node_modules/.cache/arbitre", ARBITRE_VERSION, "arbitre");
  if (existsSync(bin)) return bin;
  const { url, sha256 } = archiveFor(process.platform, process.arch);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    installArchive(new Uint8Array(await res.arrayBuffer()), sha256, bin);
  } catch (e) {
    throw new Error(`could not install arbitre from ${url} (first run needs network)`, {
      cause: e,
    });
  }
  return bin;
}

async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const inActions = !!process.env.GITHUB_ACTIONS;
  if (inActions && !Bun.which("shellcheck")) {
    throw new Error("shellcheck is not on PATH, so `run:` scripts would go unchecked");
  }
  const bin = await ensureArbitre(root);
  const format = inActions ? "github" : "text";
  const r = spawnSync(bin, ["--strict-exit", "--no-online", "--format", format], {
    cwd: root,
    stdio: "inherit",
  });
  if (r.error) throw r.error;
  if (r.status !== 0) return r.status ?? 1;
  const template = lintCiTemplate(bin);
  if (template !== 0) return template;
  console.log(`✓ workflows: arbitre ${ARBITRE_VERSION} found nothing`);
  return 0;
}

/** The template can't pin a digest: the project picks the Postgres major. */
const TEMPLATE_DB_CONFIG = `ignores:
  - rule: unpinned-images
    file: .github/workflows/ci.yml
    reason: The image is a placeholder for the major version the project picks.
`;

/** Renders every variant of the CI template into a temp repo and lints it like `.github/`. */
function lintCiTemplate(bin: string): number {
  const dir = mkdtempSync(join(tmpdir(), "ci-template-lint-"));
  const run = (cmd: string, args: string[], cwd: string): number => {
    const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
    if (r.error) throw r.error;
    return r.status ?? 1;
  };
  try {
    for (const db of [false, true]) {
      for (const suite of [false, true]) {
        const cwd = join(dir, `${db ? "db" : "no-db"}${suite ? "-suite" : ""}`);
        mkdirSync(join(cwd, ".git"), { recursive: true });
        if (run("sh", ["-ec", ciTemplateCommands({ db }).join("\n")], cwd) !== 0) return 1;
        const ci = join(cwd, ".github/workflows/ci.yml");
        if (suite) writeFileSync(ci, withSuite(readFileSync(ci, "utf8")));
        if (db) writeFileSync(join(cwd, ".github/arbitre.yaml"), TEMPLATE_DB_CONFIG);
        const status = run(bin, ["--strict-exit", "--no-online"], cwd);
        if (status !== 0) {
          console.error(
            `✗ CI template (${db ? "database" : "no database"}${suite ? ", suite" : ""})`,
          );
          return status;
        }
      }
    }
    return Bun.which("shellcheck")
      ? run("shellcheck", [join(CI_TEMPLATE_DIR, "ci-plan.sh")], dir)
      : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (e) {
    const { message, cause } = e as Error;
    console.error(`✗ workflows: ${message}${cause instanceof Error ? `: ${cause.message}` : ""}`);
    process.exitCode = 1;
  }
}
