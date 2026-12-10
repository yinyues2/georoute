/**
 * DOM insertion method wrapping.
 *
 * Arkenfox creates iframes via innerHTML + appendChild and immediately
 * accesses window[numberOfIframes] synchronously. MutationObserver is
 * async and fires too late. We wrap DOM insertion methods to synchronously
 * scan inserted nodes for iframes and patch them before the next line
 * of JS executes.
 */

import { scanAndPatchIframes } from "./iframe-patching";
import {
  originalAppendChild,
  originalInsertBefore,
  originalReplaceChild,
  originalAppend,
  originalPrepend,
  originalReplaceWith,
  originalInsertAdjacentElement,
} from "./state";
import { installOverride } from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Install DOM insertion method wrappers and MutationObserver fallback.
 * Called by index.ts during initialization.
 */
export function installDomInsertionWrapping(): void {
  // Wrap Node.prototype.appendChild
  // When a DocumentFragment is appended, its children move to the parent
  // and the fragment becomes empty. We snapshot children before insertion.
  installOverride(Node.prototype, "appendChild", function <T extends Node>(this: Node, node: T): T {
    const isFragment = node instanceof DocumentFragment;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const children: Node[] = isFragment ? Array.from((node as any).childNodes as NodeList) : [];
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = originalAppendChild.call(this, node) as any;
    if (isFragment) {
      logger.trace("DOM insertion (appendChild): DocumentFragment, scanning children");
      for (const child of children) scanAndPatchIframes(child);
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Node.prototype.insertBefore
  installOverride(Node.prototype, "insertBefore", function <
    T extends Node,
  >(this: Node, node: T, ref: Node | null): T {
    const isFragment = node instanceof DocumentFragment;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const children: Node[] = isFragment ? Array.from((node as any).childNodes as NodeList) : [];
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = originalInsertBefore.call(this, node, ref) as any;
    if (isFragment) {
      for (const child of children) scanAndPatchIframes(child);
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Node.prototype.replaceChild
  installOverride(Node.prototype, "replaceChild", function <
    T extends Node,
  >(this: Node, node: Node, old: T): T {
    const isFragment = node instanceof DocumentFragment;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const children: Node[] = isFragment ? Array.from((node as any).childNodes as NodeList) : [];
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = originalReplaceChild.call(this, node, old) as any;
    if (isFragment) {
      for (const child of children) scanAndPatchIframes(child);
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Element.prototype.append
  installOverride(
    Element.prototype,
    "append",
    function (this: Element, ...nodes: (Node | string)[]): void {
      originalAppend.apply(this, nodes);
      for (const n of nodes) {
        if (n instanceof Node) scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.prepend
  installOverride(
    Element.prototype,
    "prepend",
    function (this: Element, ...nodes: (Node | string)[]): void {
      originalPrepend.apply(this, nodes);
      for (const n of nodes) {
        if (n instanceof Node) scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.replaceWith
  installOverride(
    Element.prototype,
    "replaceWith",
    function (this: Element, ...nodes: (Node | string)[]): void {
      originalReplaceWith.apply(this, nodes);
      for (const n of nodes) {
        if (n instanceof Node) scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.insertAdjacentElement
  installOverride(
    Element.prototype,
    "insertAdjacentElement",
    function (this: Element, position: InsertPosition, element: Element): Element | null {
      const result = originalInsertAdjacentElement.call(this, position, element);
      scanAndPatchIframes(element);
      return result;
    }
  );

  // Deliberately leave `Element.prototype.innerHTML` and
  // `Element.prototype.insertAdjacentHTML` native: wrapping HTML-parser entry
  // points puts this extension script at the top of the V8 stack whenever ANY
  // site parses malformed SVG (`<path> attribute d`) or inserts speculation
  // rules, causing Chromium to blame the extension in `chrome://extensions/`.
  // Detached `div.innerHTML = "<iframe>"` followed by `appendChild(div)` is
  // already caught synchronously by `Node.prototype.appendChild`, direct
  // `iframe.contentWindow` access is caught by the getter override, and
  // connected HTML mutations are covered by the MutationObserver below (plus
  // renderer-wide CDP overrides in Engine-level Spoofing mode).

  // Fallback: MutationObserver for edge cases (e.g., iframes created by
  // browser internals or patterns we haven't wrapped).
  const iframeObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.addedNodes)) {
        scanAndPatchIframes(node);
      }
    }
  });

  if (document.documentElement) {
    iframeObserver.observe(document.documentElement, { childList: true, subtree: true });
  }
}
