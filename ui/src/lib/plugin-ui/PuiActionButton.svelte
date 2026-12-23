<script lang="ts">
  import { fromAction } from "svelte/attachments";
  // Interactive `action-button` node (issue #1209): a clickable control that POSTs a
  // plugin-authored JSON body to one of THIS plugin's own routes. The owning plugin id comes
  // from context (PluginUIRoot), never from node props — that is what scopes the request to
  // the plugin's own namespace. `label`/`confirm` are verbatim plugin DATA (never i18n).
  import { getContext } from "svelte";
  import type { PluginUINode } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { invokePluginRoute } from "#lib/api.js";
  import { toasts } from "#lib/toasts.svelte.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { toneColor } from "./tones";
  import { PLUGIN_FORM_CONTEXT, PLUGIN_ID_CONTEXT, type PluginFormScope } from "./context";
  import { routeFailureText } from "./route-failure";
  import { safePath } from "./safe-path";

  let { node }: { node: PluginUINode } = $props();

  // Context-absent (a bare PluginUIRenderer mount with no PluginUIRoot wrapper): with no
  // plugin id there is no well-formed route — render disabled and never fetch.
  const pluginId = getContext<string | undefined>(PLUGIN_ID_CONTEXT);
  // The view's editable fields (issue #1961). Absent on a bare mount, in which case a
  // `submit` button simply posts its static body.
  const form = getContext<PluginFormScope | undefined>(PLUGIN_FORM_CONTEXT);

  const p = $derived(node.props ?? {});
  const label = $derived(String(p.label ?? ""));
  const accent = $derived(toneColor(p.tone));
  const confirmText = $derived(
    typeof p.confirm === "string" && p.confirm.trim().length > 0 ? p.confirm : null,
  );

  function isObj(x: unknown): x is Record<string, unknown> {
    return !!x && typeof x === "object" && !Array.isArray(x);
  }

  const route = $derived(isObj(p.route) ? p.route : null);
  const method = $derived(route?.["method"] === "POST" ? "POST" : null);
  const path = $derived(typeof route?.["path"] === "string" ? (route["path"] as string) : "");
  const body = $derived(p.body);
  const submits = $derived(p.submit === true);

  /** The body actually sent. With `submit`, the view's input fields are folded in — read at
   *  CLICK time, so the operator's latest keystroke is included without the form scope having
   *  to be reactive. Fields WIN over a colliding static `body` key: the field is the live
   *  value, the static body is the constant the plugin baked in at publish time. A non-object
   *  `body` (a plugin quirk — the seam allows any JSON) cannot be spread, so the fields
   *  replace it outright rather than silently dropping the operator's edits. */
  function requestBody(): unknown {
    if (!submits) return body;
    const fields = form?.snapshot() ?? {};
    return isObj(body) ? { ...body, ...fields } : fields;
  }

  // Actionable only with a plugin id (context present) AND a valid POST route.
  const ready = $derived(!!pluginId && method === "POST" && safePath(path));

  /** Set when this button saves a `form`: then it is live only while there is something to save. */
  const edits = $derived(submits ? form?.edits : undefined);
  const clean = $derived(edits !== undefined && !edits.dirty);

  let pending = $state(false);
  let confirming = $state(false);

  function onclick() {
    if (!ready || pending || clean) return;
    if (confirmText) {
      confirming = true;
      return;
    }
    void fire();
  }

  async function fire() {
    confirming = false;
    if (!ready || pending || !pluginId) return;
    pending = true;
    const sent = requestBody();
    // Before the POST: the plugin republishes from its route, ahead of the reply.
    edits?.arm();
    try {
      const text = await invokePluginRoute(pluginId, "POST", path, sent);
      toasts.info(text.length > 0 ? text : m.plugin_action_done());
    } catch (e) {
      edits?.disarm();
      toasts.info(routeFailureText(e), {
        alert: true,
        key: `plugin-action:${pluginId}:${path}`,
      });
    } finally {
      pending = false;
    }
  }
</script>

<div class="pui-action-row">
  <button
    type="button"
    class="gbtn pui-action"
    style:--accent={edits?.dirty ? "var(--color-amber)" : accent}
    disabled={!ready || pending || clean}
    aria-busy={pending}
    {onclick}
  >
    {label}
  </button>
  {#if edits}
    <span class="unsaved" role="status">{edits.dirty ? m.plugin_ui_unsaved() : ""}</span>
  {/if}
</div>

{#if confirming && confirmText}
  <div
    class="overlay"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) confirming = false;
    }}
  >
    <div
      class="card"
      role="dialog"
      aria-modal="true"
      aria-label={m.plugin_action_confirm_title()}
      {@attach fromAction(dialog, () => ({ onclose: () => (confirming = false) }))}
    >
      <p class="desc">{confirmText}</p>
      <div class="actions">
        <button type="button" class="gbtn" onclick={() => (confirming = false)}>
          {m.common_cancel()}
        </button>
        <button type="button" class="gbtn primary" style:--accent={accent} onclick={fire}>
          {label}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Canonical .gbtn recipe (see /design-system). Tone tints the resting border/text via
     --accent so the button reads with its semantic hue; hover/focus keep the amber affordance. */
  .pui-action-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: none;
    max-width: 100%;
  }
  .unsaved {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 5px 10px;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s;
  }
  .pui-action {
    color: var(--accent, var(--color-muted));
    border-color: var(--accent, var(--color-line));
  }
  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .gbtn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .gbtn.primary {
    border-color: var(--accent, var(--color-amber));
    color: var(--accent, var(--color-amber));
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 20;
  }
  .card {
    width: min(380px, 92vw);
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .desc {
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.4;
    word-break: break-word;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  @media (pointer: coarse) {
    .gbtn {
      min-height: 44px;
    }
  }
</style>
