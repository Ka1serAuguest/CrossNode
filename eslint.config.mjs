import babelParser from '@babel/eslint-parser';
import reactHooks from 'eslint-plugin-react-hooks';

const makeLanguageOptions = (jsx) => ({
  parser: babelParser,
  parserOptions: {
    requireConfigFile: false,
    babelOptions: {
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: jsx ? ['typescript', 'jsx'] : ['typescript'] },
    },
  },
});

const coreCorrectnessRules = {
  'no-debugger': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-unreachable': 'error',
  'no-constant-binary-expression': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-loss-of-precision': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'no-compare-neg-zero': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
  'no-var': 'error',
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
};

const workbenchRules = {
  ...coreCorrectnessRules,
  'react-hooks/rules-of-hooks': 'error',
  'react-hooks/exhaustive-deps': 'error',
  'no-restricted-imports': [
    'error',
    {
      paths: [
        {
          name: 'zod',
          allowTypeImports: true,
          message:
            'Do not bundle zod into the browser workbench; use import type or zero-zod helpers.',
        },
      ],
    },
  ],
};

const backendRules = {
  ...coreCorrectnessRules,
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          group: ['**/workbench/src/**'],
          message: 'Backend packages and scripts must not import browser workbench source files.',
        },
      ],
    },
  ],
};

// Syntax-only Babel parsing works with the project's native TypeScript 7 compiler.
// Type checking remains the responsibility of `npm run check`.
export default [
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/generated/**', '**/target/**', '**/*.d.ts'],
  },
  {
    files: ['tests/**/*.test.ts'],
    languageOptions: makeLanguageOptions(false),
    rules: coreCorrectnessRules,
  },
  {
    files: ['packages/workbench/src/**/*.ts'],
    languageOptions: makeLanguageOptions(false),
    plugins: { 'react-hooks': reactHooks },
    rules: workbenchRules,
  },
  {
    files: ['packages/workbench/src/**/*.tsx'],
    languageOptions: makeLanguageOptions(true),
    plugins: { 'react-hooks': reactHooks },
    rules: workbenchRules,
  },
  {
    files: ['packages/*/src/**/*.ts', 'packages/workbench/*.ts', 'scripts/**/*.ts'],
    ignores: ['packages/workbench/src/**'],
    languageOptions: makeLanguageOptions(false),
    rules: backendRules,
  },
  {
    files: ['packages/*/src/**/*.tsx'],
    ignores: ['packages/workbench/src/**'],
    languageOptions: makeLanguageOptions(true),
    rules: backendRules,
  },
];
