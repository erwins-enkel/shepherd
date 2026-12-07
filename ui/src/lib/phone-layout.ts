// The app's phone layout (`mobile` in routes/+page.svelte): the viewport is narrow OR short. Width
// ≤768px is the phone breakpoint; height ≤600px catches wide-but-short viewports (an unfolded
// foldable in split-screen landscape, ordinary phone landscape, a short desktop window) that would
// otherwise land in the desktop branch and get crushed — its fixed-height chrome assumes a tall
// viewport. Both terms are parenthesised so Svelte's MediaQuery passes the comma to matchMedia
// verbatim as a top-level OR. Shared so surfaces that switch on their own (the context menu's
// bottom sheet) agree with the page's layout.
export const PHONE_LAYOUT_QUERY = "(max-width: 768px), (max-height: 600px)";
