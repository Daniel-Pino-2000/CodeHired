import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Unit and component tests run in jsdom. The end-to-end tests live in /e2e and run with Playwright.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: { modules: { classNameStrategy: 'non-scoped' } }
  }
})
