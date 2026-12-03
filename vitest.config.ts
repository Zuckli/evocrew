import { configDefaults, defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['**/*.test.ts', '**/*.test.tsx'], exclude: [...configDefaults.exclude, '**/.data/**', 'vendor/**'], testTimeout: 15000, hookTimeout: 15000, fileParallelism: false } });
