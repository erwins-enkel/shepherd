<script lang="ts">
  import type { SettingsNavState } from "#lib/settings-search.js";

  // A plugin's state mark. Shape carries it as well as color: filled = on, ring = off,
  // triangle = timed out, square = errored. Decorative on its own, so pair it with the state in words.
  let { state }: { state: SettingsNavState | null } = $props();
</script>

<span class={["mark", state]} aria-hidden="true"></span>

<style>
  .mark {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 50%;
    box-sizing: border-box;
  }
  .on {
    background: var(--status-done);
  }
  .off {
    border: 1px solid var(--color-muted);
  }
  .warn {
    background: var(--status-warn);
    border-radius: 0;
    clip-path: polygon(50% 0, 100% 100%, 0 100%);
  }
  .error {
    background: var(--color-red);
    border-radius: 0;
  }
</style>
