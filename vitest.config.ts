import { defineConfig } from "vitest/config";
export default defineConfig({ test: {
  exclude: ["**/node_modules/**", "**/.worktrees/**", "**/.saddle/**", "**/dist/**"],
  setupFiles: ["./test/isolation.ts"],
  maxWorkers: 4,
  testTimeout: 30_000,
  hookTimeout: 30_000,
} });
