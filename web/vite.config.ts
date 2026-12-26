import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { copyFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** GitHub Pages-style hosts serve 404.html for unknown paths: make it the SPA shell. */
const spaFallback = () => ({
  name: 'aegis-spa-404',
  apply: 'build' as const,
  closeBundle() {
    const out = resolve(__dirname, 'dist');
    copyFileSync(resolve(out, 'index.html'), resolve(out, '404.html'));
  },
});

export default defineConfig({
  plugins: [
    react(),
    spaFallback(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Aegis AI',
        short_name: 'Aegis AI',
        description: 'Self-hosted AI agent workspace',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        display: 'standalone',
        start_url: '/',
        icons: [{ src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // API calls and downloads (/api/...) must always reach the server, never the SPA shell.
        navigateFallbackDenylist: [/^\/api\//],
        // config.js is edited per deployment; always fetch it fresh.
        globIgnores: ['**/config.js'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    chunkSizeWarningLimit: 1600,
  },
});
