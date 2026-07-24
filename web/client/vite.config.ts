import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // 开发时代理到后端
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
  // 构建产物输出到 dist/，由 Node 后端 serve
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
