/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies /api to the backend so the browser sees one origin.
// That keeps SameSite=Strict, HttpOnly cookies working without CORS.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // ws: true also proxies the real-time WebSocket (/api/v1/collab/...).
    proxy: { '/api': { target: process.env.API_URL ?? 'http://127.0.0.1:4000', changeOrigin: false, ws: true } },
  },
  test: { environment: 'jsdom', setupFiles: ['./src/test-setup.ts'] },
});
