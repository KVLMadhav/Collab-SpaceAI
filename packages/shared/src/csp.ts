import { z } from 'zod';

/**
 * Day 7: browsers enforce the app's Content-Security-Policy (`script-src 'self'`, no 'unsafe-eval').
 * Zod probes for `new Function` support on first use to speed up validation; under the policy the probe
 * fails (zod falls back on its own) but the browser files a CSP violation every time. Turning the JIT off
 * up front keeps the violation log clean, so a real violation stands out. Call once, before any parsing.
 */
export function enableEvalFreeValidation(): void {
  z.config({ jitless: true });
}

// In a browser, apply it as soon as this package loads: schemas elsewhere may parse during module setup,
// before the app's entry point gets a chance to call the function.
if (typeof document !== 'undefined') enableEvalFreeValidation();
