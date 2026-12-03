import { defineConfig } from 'vite';

const target = 'http://127.0.0.1:8787';

// In development the UI runs on :5173 and proxies the API to the Fastify server.
// The server refuses requests whose Origin differs from its Host, so the proxy
// rewrites Origin to the API's own address (this only affects the dev setup).
const proxy = {
  target,
  changeOrigin: true,
  configure: (p: { on: (ev: 'proxyReq', fn: (req: { setHeader: (k: string, v: string) => void }) => void) => void }) =>
    p.on('proxyReq', (req) => req.setHeader('origin', target)),
};

export default defineConfig({
  server: { proxy: { '/api': proxy, '/health': target } },
});
