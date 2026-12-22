import { m } from "#lib/paraglide/messages.js";

/**
 * Friendly display label for a model alias — the RECORD label.
 *
 * Use this wherever the value being rendered was STORED AT SPAWN/SUBMIT TIME: a
 * session card before runtime telemetry arrives, the status bar, the plan panel,
 * the review-in-flight banner, the viewport, experiment groups. For a run that
 * already happened, the only honest label is what that run was configured with.
 *
 * This is why the floating aliases ("opus", "sonnet", …) deliberately render as
 * the bare token here and NOT as "Opus (latest)": `opus` resolves to whatever the
 * installed CLI calls the newest Opus, so labelling an archived session "latest"
 * would claim it ran today's model when it ran whichever was current back then.
 * For present-tense surfaces — a run that has not happened yet — use
 * {@link configuredModelLabel} instead.
 *
 * The bracketed 1M-context aliases ("opus[1m]" / "sonnet[1m]") are valid `--model`
 * values but must never surface to users as the raw token — they render as a
 * localized "Opus (1M context)" etc. The pinned full model names
 * ("claude-opus-5") likewise render as "Opus 5" rather than the raw id; they are
 * safe on both surfaces because a pinned name means the same model forever.
 * Every other alias is a plain identifier and renders as-is.
 */
export function modelLabel(alias: string): string {
  switch (alias) {
    case "claude-mythos-5-2":
      return m.model_label_mythos_5_2();
    case "claude-mythos-5-1":
      return m.model_label_mythos_5_1();
    case "claude-fable-5-2":
      return m.model_label_fable_5_2();
    case "claude-fable-5-1":
      return m.model_label_fable_5_1();
    case "opus[1m]":
      return m.model_label_opus_1m();
    case "sonnet[1m]":
      return m.model_label_sonnet_1m();
    case "claude-sonnet-5-6":
      return m.model_label_sonnet_5_6();
    case "claude-sonnet-5-6[1m]":
      return m.model_label_sonnet_5_6_1m();
    case "claude-sonnet-5-5":
      return m.model_label_sonnet_5_5();
    case "claude-sonnet-5-5[1m]":
      return m.model_label_sonnet_5_5_1m();
    case "claude-opus-5-6":
      return m.model_label_opus_5_6();
    case "claude-opus-5-6[1m]":
      return m.model_label_opus_5_6_1m();
    case "claude-opus-5-5":
      return m.model_label_opus_5_5();
    case "claude-opus-5-5[1m]":
      return m.model_label_opus_5_5_1m();
    case "claude-opus-5":
      return m.model_label_opus_5();
    case "claude-opus-5[1m]":
      return m.model_label_opus_5_1m();
    default:
      return alias;
  }
}

/** Friendly label for a concrete model id reported by a provider's runtime log. */
export function runtimeModelLabel(model: string): string {
  const claude = /^claude-(mythos|fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(
    model.replace(/-\d{8}$/, ""),
  );
  if (claude) {
    const family = claude[1]![0]!.toUpperCase() + claude[1]!.slice(1);
    return `${family} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  }

  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/.exec(model);
  if (gpt) {
    const variant = gpt[2]
      ?.split("-")
      .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
      .join(" ");
    return `GPT-${gpt[1]}${variant ? ` ${variant}` : ""}`;
  }

  return modelLabel(model);
}

/**
 * Display label for a model the operator is ABOUT TO USE — the CONFIGURED label.
 *
 * Use this wherever the rendered value describes a run that has NOT HAPPENED yet:
 * picker option rows, the New Task engine summary, the per-role "effective
 * environment" readout, the recommend dialog header. There "latest" is a true,
 * present-tense statement, and spelling it out is what distinguishes the floating
 * `opus` row from the pinned `claude-opus-5` row — otherwise the two sit side by
 * side with identical cost and fit markers and nothing tells them apart.
 *
 * Everything it does not override delegates to {@link modelLabel}, so the two
 * vocabularies differ ONLY where tense actually changes the meaning.
 *
 * Do not collapse this into `modelLabel` to "fix" the inconsistency: that would
 * relabel already-run sessions (see the note there). `model-guidance.test.ts`
 * pins both sides of the split.
 */
export function configuredModelLabel(alias: string): string {
  switch (alias) {
    case "codex-latest-astra":
      return m.model_configured_codex_astra_latest();
    case "codex-latest-luna":
      return m.model_configured_codex_luna_latest();
    case "codex-latest-sol":
      return m.model_configured_codex_sol_latest();
    case "codex-latest-terra":
      return m.model_configured_codex_terra_latest();
    case "fable":
      return m.model_configured_fable_latest();
    case "opus":
      return m.model_configured_opus_latest();
    case "opus[1m]":
      return m.model_configured_opus_1m_latest();
    case "sonnet":
      return m.model_configured_sonnet_latest();
    case "sonnet[1m]":
      return m.model_configured_sonnet_1m_latest();
    default:
      return modelLabel(alias);
  }
}
