import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The browser calls /cp/*; the dev and preview servers forward it to the Control Plane API.
const proxy = {
  '/cp': {
    target: process.env.HOS_CONTROL_PLANE_PROXY_TARGET ?? 'http://127.0.0.1:4000',
    rewrite: (path: string) => path.replace(/^\/cp/, ''),
  },
};
// Development only: the local identity issuer (tools/dev-identity) stands in for the provider.
const devProxy = {
  ...proxy,
  '/idp': {
    target: process.env.HOS_DEV_IDENTITY_TARGET ?? 'http://127.0.0.1:4100',
    rewrite: (path: string) => path.replace(/^\/idp/, ''),
  },
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5174, strictPort: true, proxy: devProxy },
  preview: { port: 4174, strictPort: true, proxy },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
  },
});
