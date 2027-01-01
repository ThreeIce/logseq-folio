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
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/logseq/active-graph.ts', 'src/dev/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='datascriptQuery']",
          message:
            'Use runActiveDatascriptQuery from src/logseq/active-graph.ts instead of calling datascriptQuery directly.',
        },
        {
          selector: "CallExpression[callee.property.name='customQuery']",
          message: 'Use src/logseq/active-graph.ts instead of calling customQuery directly.',
        },
        {
          selector: "MemberExpression[object.property.name='DB'][property.name='q']",
          message: 'Use src/logseq/active-graph.ts instead of accessing DB.q directly.',
        },
        {
          selector: "CallExpression[callee.property.name='getPage']",
          message:
            'Use getActivePage (or hasAnyPageTitleIncludingRecycled) from src/logseq/active-graph.ts instead of calling getPage directly.',
        },
        {
          selector: "CallExpression[callee.property.name='getProperty']",
          message:
            'Use getActiveProperty from src/logseq/active-graph.ts instead of calling getProperty directly.',
        },
        {
          selector: "CallExpression[callee.property.name='getTag']",
          message:
            'Use getActiveTag from src/logseq/active-graph.ts instead of calling getTag directly.',
        },
        {
          selector: "CallExpression[callee.property.name='getAllProperties']",
          message:
            'Use getActiveAllProperties from src/logseq/active-graph.ts instead of calling getAllProperties directly.',
        },
        {
          selector: "CallExpression[callee.property.name='getAllTags']",
          message:
            'Use getActiveAllTags from src/logseq/active-graph.ts instead of calling getAllTags directly.',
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
      'src/migration/**/*.ts',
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
