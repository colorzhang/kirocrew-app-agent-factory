import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const BACKEND = 'http://127.0.0.1:8101';

// The proxy pipes responses through unbuffered, so SSE (/api/runs/:id/stream) streams as is; `timeout: 0` keeps
// long-lived streams from being cut by socket timeouts.
const proxy = { '/api': { target: BACKEND, changeOrigin: false, timeout: 0, proxyTimeout: 0 } };

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5180, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port: 5180, strictPort: true, proxy },
  build: { target: 'es2022', chunkSizeWarningLimit: 900 },
});
