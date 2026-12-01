import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The browser calls /api/*; the dev and preview servers forward it to the HOS API.
const apiTarget = process.env.HOS_API_PROXY_TARGET ?? 'http://127.0.0.1:3000';
const apiProxy = {
  '/api': {
    target: apiTarget,
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

// Development only: the local identity issuer (tools/dev-identity) stands in for the provider (D-021).
const devProxy = {
  ...apiProxy,
  '/idp': {
    target: process.env.HOS_DEV_IDENTITY_TARGET ?? 'http://127.0.0.1:4100',
    rewrite: (path: string) => path.replace(/^\/idp/, ''),
  },
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy: devProxy },
  preview: { port: 4173, strictPort: true, proxy: apiProxy },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
  },
});
