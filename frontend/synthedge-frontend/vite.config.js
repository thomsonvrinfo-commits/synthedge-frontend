import path from "node:path"
import { fileURLToPath } from "node:url"
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// https://vite.dev/config/
export default defineConfig({
  logLevel: 'error', // Suppress warnings, only show errors
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  plugins: [
    react(),
  ],
  // Unit tests cover pure logic (trade engine, R maths, time anchoring) — no DOM needed.
  test: {
    environment: 'node',
    include: ['src/**/*.test.{js,jsx,ts}'],
  },
});
