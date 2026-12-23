import type { Component } from "svelte";
import PuiStack from "./PuiStack.svelte";
import PuiForm from "./PuiForm.svelte";
import PuiSection from "./PuiSection.svelte";
import PuiText from "./PuiText.svelte";
import PuiBadge from "./PuiBadge.svelte";
import PuiMeter from "./PuiMeter.svelte";
import PuiTable from "./PuiTable.svelte";
import PuiKeyValue from "./PuiKeyValue.svelte";
import PuiCallout from "./PuiCallout.svelte";
import PuiGauge from "./PuiGauge.svelte";
import PuiSparkline from "./PuiSparkline.svelte";
import PuiTimeSeries from "./PuiTimeSeries.svelte";
import PuiBarChart from "./PuiBarChart.svelte";
import PuiTimeline from "./PuiTimeline.svelte";
import PuiActionButton from "./PuiActionButton.svelte";
import PuiTextInput from "./PuiTextInput.svelte";
import PuiSelect from "./PuiSelect.svelte";
import PuiMultiSelect from "./PuiMultiSelect.svelte";
import PuiActionList from "./PuiActionList.svelte";
import PuiCheckbox from "./PuiCheckbox.svelte";
import PuiNumberInput from "./PuiNumberInput.svelte";

/** Whitelist of plugin UI node types. Unknown types fall through to UnknownNodeTile. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const PLUGIN_UI_REGISTRY: Record<string, Component<any>> = {
  stack: PuiStack,
  section: PuiSection,
  form: PuiForm,
  text: PuiText,
  badge: PuiBadge,
  meter: PuiMeter,
  table: PuiTable,
  "key-value": PuiKeyValue,
  callout: PuiCallout,
  gauge: PuiGauge,
  sparkline: PuiSparkline,
  "time-series": PuiTimeSeries,
  "bar-chart": PuiBarChart,
  timeline: PuiTimeline,
  "action-button": PuiActionButton,
  "action-list": PuiActionList,
  // Input nodes (issue #1961) — these contribute named fields to a `submit: true`
  // action-button's body; none of them POSTs on its own.
  "text-input": PuiTextInput,
  select: PuiSelect,
  "multi-select": PuiMultiSelect,
  checkbox: PuiCheckbox,
  number: PuiNumberInput,
};
