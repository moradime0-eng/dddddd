import tsParser from '@typescript-eslint/parser';

export default [
  {
    ignores: ['.angular/**', 'dist/**', 'out-tsc/**', 'node_modules/**'],
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    rules: {
      // Angular templates and TypeScript's type checker own these concerns;
      // keep the lightweight workspace lint focused on parse-safe JS issues.
      'no-undef': 'off',
      'no-unused-vars': 'warn',
      'no-console': 'warn',
    },
  },
];
