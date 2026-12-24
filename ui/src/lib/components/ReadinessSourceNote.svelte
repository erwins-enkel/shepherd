<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ScanSource } from "#lib/types.js";
  import { isStaleSource } from "./readiness-view";

  // What the score describes, and a warning when merged work may be missing from it.
  let { source }: { source: ScanSource } = $props();

  function sourceText(s: ScanSource): string {
    if (s.kind === "checkout")
      return s.reason === "no_remote"
        ? m.readiness_source_local()
        : m.readiness_source_unresolved();
    const at = { ref: `origin/${s.branch}`, sha: s.sha.slice(0, 7) };
    return s.refreshed ? m.readiness_source_remote(at) : m.readiness_source_stale(at);
  }
  const stale = $derived(isStaleSource(source));
</script>

<div class={["source", { stale }]} role={stale ? "status" : undefined}>{sourceText(source)}</div>

<style>
  .source {
    font-size: var(--fs-meta);
    color: var(--color-faint);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  .stale {
    color: var(--color-warn);
  }
</style>
