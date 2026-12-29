import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

// Flat config (ESLint 9). `next lint` was removed in Next 16, so `npm run lint` runs `eslint .` directly.
export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // AudioWorklet global scope (runs on the audio rendering thread, not window).
    files: ['public/worklets/**/*.js'],
    languageOptions: {
      globals: {
        registerProcessor: 'readonly',
        AudioWorkletProcessor: 'readonly',
        sampleRate: 'readonly',
        currentTime: 'readonly',
      },
    },
  },
  globalIgnores(['.next/**', 'out/**', 'build/**', 'next-env.d.ts']),
]);
