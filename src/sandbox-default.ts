import { homedir } from "node:os";
import { config } from "./config";
import {
  cachedBackend,
  detectBackend,
  effectiveDefaultProfile,
  safeRealpath,
  type SandboxBackend,
  type SandboxProfile,
} from "./sandbox";

/** The real cached bwrap self-test with the same probe env every spawn path passes (the verdict is
 *  pinned per process, so whichever caller probes first must use the right node). */
function probeBackend(): SandboxBackend {
  return detectBackend({
    home: homedir(),
    claudeDir: config.claudeDir,
    nodeBinReal: safeRealpath(config.nodeBin),
  });
}

/**
 * The global default sandbox profile (#2100): SHEPHERD_SANDBOX_DEFAULT_PROFILE when set, else
 * `standard` where bwrap works and `trusted` where it doesn't. A repo set to `"inherit"` (or with
 * no repo_config row) resolves to this. `detect` is the caller's backend seam (tests).
 */
export function defaultSandboxProfile(detect: () => SandboxBackend = probeBackend): SandboxProfile {
  return effectiveDefaultProfile(config.sandboxDefaultProfileOverride, detect);
}

/** The host can sandbox: the cached bwrap verdict says the self-test passed (#4586). Read-only — it
 *  never runs the sync self-test on the server loop; a host not yet probed (right after boot,
 *  before the first spawn or diagnostics tick) reads false, and a failed verdict reads false. */
export function sandboxBackendWorks(): boolean {
  return cachedBackend() === "bwrap";
}

/** The global default profile WITHOUT probing (#4596): reads the cached bwrap verdict only, so a
 *  route on the server loop never runs the sync self-test. An unprobed host reads `trusted`
 *  (errs toward warning); a failed self-test reads `standard`, as at spawn. */
export function cachedDefaultSandboxProfile(): SandboxProfile {
  return effectiveDefaultProfile(
    config.sandboxDefaultProfileOverride,
    () => cachedBackend() ?? null,
  );
}
