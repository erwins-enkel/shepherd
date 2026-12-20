import { findDesigLinks } from "./desigLinks";

/** Replace each `find` range in the text of sanitized Markdown with a link `build` fills in,
 *  preserving code and existing links. Links are made with createElement/textContent only. */
export function linkifyText<T extends { start: number; end: number }>(
  root: HTMLElement,
  find: (text: string) => T[],
  build: (a: HTMLAnchorElement, link: T) => void,
) {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.parentElement?.closest("code, pre, a")) nodes.push(node);
  }
  for (const node of nodes) {
    const text = node.data;
    const links = find(text);
    if (links.length === 0) continue;
    const fragment = doc.createDocumentFragment();
    let start = 0;
    for (const link of links) {
      fragment.append(text.slice(start, link.start));
      const a = doc.createElement("a");
      build(a, link);
      a.textContent = text.slice(link.start, link.end);
      fragment.append(a);
      start = link.end;
    }
    fragment.append(text.slice(start));
    node.replaceWith(fragment);
  }
}

/** Link known designations in sanitized Markdown, preserving code and existing links. */
export function linkifySessionDesignations(root: HTMLElement, live: ReadonlyMap<string, string>) {
  linkifyText(
    root,
    (text) => findDesigLinks(text, live),
    (a, link) => {
      a.href = `#session-${encodeURIComponent(link.id)}`;
      a.dataset.sessionId = link.id;
    },
  );
}
