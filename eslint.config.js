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

const noZoteroLeakagePattern = {
  group: [
    '**/sources/zotero',
    '**/sources/zotero/*',
    '../sources/zotero',
    '../sources/zotero/*',
    './sources/zotero',
    './sources/zotero/*',
  ],
  message: 'Zotero source details must not leak outside src/sources/zotero/** and src/index.ts.',
};

const noUnstableEffectPattern = {
  group: ['effect/unstable', 'effect/unstable/*'],
  message: 'Do not import effect/unstable/* APIs.',
};

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'docs/**', '.cache/**', 'artifacts/**'],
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
          patterns: [noReadwiseLeakagePattern, noZoteroLeakagePattern, noUnstableEffectPattern],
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
          patterns: [
            noDirectEffectPattern,
            noReadwiseLeakagePattern,
            noZoteroLeakagePattern,
            noUnstableEffectPattern,
          ],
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
            {
              group: [
                './zotero',
                './zotero/*',
                '**/sources/zotero',
                '**/sources/zotero/*',
              ],
              message: noZoteroLeakagePattern.message,
            },
            noUnstableEffectPattern,
          ],
        },
      ],
    },
  },
  {
    files: ['src/sources/readwise/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../zotero',
                '../zotero/*',
                '**/sources/zotero',
                '**/sources/zotero/*',
              ],
              message: noZoteroLeakagePattern.message,
            },
            noUnstableEffectPattern,
          ],
        },
      ],
    },
  },
  {
    files: ['src/sources/zotero/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../readwise',
                '../readwise/*',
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
