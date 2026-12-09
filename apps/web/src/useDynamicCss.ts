import { useEffect } from 'react';

/**
 * Applies generated CSS through a constructable stylesheet (CSSOM) instead of a <style> element.
 * Day 7: the production Content-Security-Policy is `style-src 'self'`, which blocks inline <style>
 * elements; CSSOM rules are not inline markup, so they still apply. Without CSSOM support (older
 * browsers, jsdom in unit tests) the decoration is simply skipped: it is cosmetic.
 */
export function useDynamicCss(css: string) {
  useEffect(() => {
    if (!css || typeof CSSStyleSheet === 'undefined' || !('adoptedStyleSheets' in document)) return;
    let sheet: CSSStyleSheet;
    try {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
    } catch {
      return;
    }
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    };
  }, [css]);
}
