// Shared Svelte context for the plugin-UI renderer tree (issue #1209).
//
// The renderer chain (PluginUIRenderer → PuiStack → PluginUIRenderer → …) passes only the
// node, so a deeply-nested interactive node has no idea which plugin it belongs to. The
// `action-button` node needs the owning plugin id to POST to `/api/plugins/<id>/<path>` —
// and crucially, sourcing it from context (NOT from node props) is what scopes a button to
// its OWN plugin namespace: a plugin cannot target another plugin's routes.
//
// PluginUIRoot calls setContext(PLUGIN_ID_CONTEXT, id) once at the view root; descendants
// read it with getContext. A Symbol key avoids collision with any plugin-authored data.

export const PLUGIN_ID_CONTEXT = Symbol("plugin-ui:plugin-id");

/** The editable fields of one form (issue #1961), keyed by each input node's `name`.
 *
 *  Input nodes never POST on their own — they write here, and an `action-button` with
 *  `submit: true` folds `snapshot()` into its request body. That keeps "POST a plugin-authored
 *  body to your own route" the single network primitive, so the namespace guard above applies
 *  unchanged: the fields ride along on a request that was already scoped to the plugin.
 *
 *  PluginUIRoot sets one for the whole view (one `publishUI` call); a `form` node sets a narrower
 *  one, with `edits`, for its own subtree. The values are deliberately NOT `$state`: nothing
 *  renders from them, the button reads them once, at click time. */
export interface PluginFormScope {
  /** Register or update one field's current value. */
  set(name: string, value: unknown): void;
  /** Drop a field — its node was destroyed, or the plugin re-published without it. Without
   *  this, a removed input would keep contributing a stale key to every later submit. */
  remove(name: string): void;
  /** Point-in-time COPY of every registered field. */
  snapshot(): Record<string, unknown>;
  /** Unsaved-edit tracking. Only a `form` node has it. */
  edits?: FormEdits;
}

/** Which fields of a `form` differ from what the plugin published, and which of them wait for
 *  the publish that follows a save. */
export interface FormEdits {
  /** True while any field differs from its published value. Reactive. */
  readonly dirty: boolean;
  /** The form node of the latest publish. Reactive: a field reads it to notice a publish that
   *  carries an unchanged value. */
  readonly published: unknown;
  mark(name: string, dirty: boolean): void;
  /** A save is on its way: the next publish overwrites the fields as they are now. */
  arm(): void;
  /** The save failed, so keep the edits (all fields), or this field was edited again. */
  disarm(name?: string): void;
  /** Whether this field awaits the publish after a save. Clears the mark. */
  settle(name: string): boolean;
}

export const PLUGIN_FORM_CONTEXT = Symbol("plugin-ui:form-scope");
