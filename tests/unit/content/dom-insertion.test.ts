/**
 * DOM insertion wrapping tests.
 *
 * Verifies that `installDomInsertionWrapping()` keeps HTML-parser entry points
 * (`Element.prototype.innerHTML` and `Element.prototype.insertAdjacentHTML`)
 * untouched so browser parser warnings/errors (malformed site SVGs,
 * speculation rules) are never attributed to the extension, while still
 * wrapping DOM node insertion methods (`Node.prototype.appendChild`, etc.).
 */

import { describe, expect, test } from "vitest";

describe("installDomInsertionWrapping", () => {
  test("leaves Element.prototype.innerHTML and insertAdjacentHTML native while wrapping appendChild", async () => {
    if (!("geolocation" in navigator) || !navigator.geolocation) {
      Object.defineProperty(navigator, "geolocation", {
        value: {
          getCurrentPosition: () => {},
          watchPosition: () => 0,
          clearWatch: () => {},
        },
        configurable: true,
      });
    }

    /* eslint-disable @typescript-eslint/unbound-method */
    const origInnerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    const origInsertAdjacentHTML = Element.prototype.insertAdjacentHTML;
    const origAppendChild = Node.prototype.appendChild;

    const { installDomInsertionWrapping } = await import("@/content/injected/dom-insertion");
    installDomInsertionWrapping();

    const afterInnerHTML = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    expect(afterInnerHTML?.set).toBe(origInnerHTML?.set);
    expect(Element.prototype.insertAdjacentHTML).toBe(origInsertAdjacentHTML);
    expect(Node.prototype.appendChild).not.toBe(origAppendChild);
    /* eslint-enable @typescript-eslint/unbound-method */
  });
});
