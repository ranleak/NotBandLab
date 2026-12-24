import { defineConfig } from 'vite';
declare const process: { env: Record<string, string | undefined> };
export default defineConfig({
  base: './',
  define: {
    // Optional build-time default signaling URL; user can override in-app.
    'import.meta.env.VITE_SIGNALING_URL': JSON.stringify(process.env.VITE_SIGNALING_URL || ''),
  },
  build: { target: 'es2022', sourcemap: true },
});
