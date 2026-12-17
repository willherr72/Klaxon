import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import ts from 'typescript-eslint';
import svelteConfig from './svelte.config.js';

export default defineConfig(
  globalIgnores(['dist/', 'dist-planner/', 'dist-planner-pwa/', 'dist-windows-owner/', 'dist-linux-owner/', 'dist-android-owner/', '.verification-*/', 'vite.config.mjs.timestamp-*.mjs']),
  js.configs.recommended,
  ts.configs.recommended,
  svelte.configs.recommended,
  {
    files: ['**/*.mjs', 'svelte.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/**/*.{svelte,ts}'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['**/*.svelte', '**/*.svelte.ts'],
    languageOptions: { parserOptions: { parser: ts.parser, svelteConfig } },
  },
);
