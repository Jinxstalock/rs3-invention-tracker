import { defineConfig } from 'vite';

export default defineConfig({
  /*
   * Relative base so the built app works from any path — a GitHub Pages
   * project subdirectory, a local static server, or a file server on a LAN.
   * Alt1 loads the app from a URL, and that URL is not known at build time.
   */
  base: './',
  build: {
    /*
     * Alt1 1.6.0 — still the shipping build — embeds Chromium 108. Targeting it
     * explicitly is what stops modern-but-unsupported syntax reaching users:
     * `toSorted`, `Object.groupBy`, `Promise.withResolvers` and friends all
     * parse fine locally and fail silently inside Alt1. Let the toolchain
     * enforce this rather than trying to remember the list.
     */
    target: 'chrome108',
    outDir: 'dist',
    emptyOutDir: true,
    // The dataset is ~1.8 MB of JSON; the default 500 kB warning is noise here.
    chunkSizeWarningLimit: 3000,
  },
  server: {
    port: 5173,
    // Alt1 loads the page in its own browser, so bind on all interfaces to
    // allow testing against the dev server.
    host: true,
  },
});
