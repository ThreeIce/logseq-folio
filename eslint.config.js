import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const noDirectEffectPattern = {
  group: ['effect', 'effect/*'],
  message: 'Pure sync and UI layers must not import effect or effect/* directly.',
};

const noReadwiseLeakagePattern = {
  group: [
    '**/sources/readwise',
    '**/sources/readwise/*',
    '../sources/readwise',
    '../sources/readwise/*',
    './sources/readwise',
    './sources/readwise/*',
  ],
  message: 'Readwise source details must not leak outside src/sources/readwise/** and src/index.ts.',
};

const noUnstableEffectPattern = {
  group: ['effect/unstable', 'effect/unstable/*'],
  message: 'Do not import effect/unstable/* APIs.',
};

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'docs/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [noUnstableEffectPattern],
        },
      ],
    },
  },
  {
    files: [
      'src/runtime/**/*.ts',
      'src/catalog/**/*.ts',
      'src/logseq/**/*.ts',
      'src/config/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [noReadwiseLeakagePattern, noUnstableEffectPattern],
        },
      ],
    },
  },
  {
    files: [
      'src/ui/**/*.{ts,tsx}',
      'src/reconcile/**/*.ts',
      'src/domain/**/*.ts',
      'src/i18n/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [noDirectEffectPattern, noReadwiseLeakagePattern, noUnstableEffectPattern],
        },
      ],
    },
  },
  {
    files: ['src/sources/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                './readwise',
                './readwise/*',
                '**/sources/readwise',
                '**/sources/readwise/*',
              ],
              message: noReadwiseLeakagePattern.message,
            },
            noUnstableEffectPattern,
          ],
        },
      ],
    },
  },
);
