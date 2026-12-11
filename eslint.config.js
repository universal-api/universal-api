import js from '@eslint/js';
import globals from 'globals';
import boundaries from 'eslint-plugin-boundaries';

/**
 * Architecture rules (section 5.2):
 * - a module imports another module only through its index.js;
 * - shared imports nothing from modules;
 * - simulators in tools/ never import from src/.
 */
const elements = [
  { type: 'shared', pattern: 'src/shared' },
  { type: 'module', pattern: 'src/modules/*', capture: ['name'] },
  { type: 'tool', pattern: 'tools/*', capture: ['tool'] },
  { type: 'test', pattern: 'tests' },
  { type: 'script', pattern: 'scripts' },
  { type: 'prisma', pattern: 'prisma' },
  // Last, so shared and modules match first: what is left in src/ is app.js, server.js, worker.js.
  { type: 'entry', pattern: 'src' },
];

const moduleIndex = { type: 'module', fileInternalPath: 'index.js' };

export default [
  {
    ignores: ['node_modules/**', 'coverage/**', 'tools/*/node_modules/**'],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Date',
          property: 'now',
          message: 'Use now() from src/shared/clock.js so tests can control time.',
        },
      ],
      eqeqeq: ['error', 'always'],
      'prefer-const': 'error',
    },
  },
  {
    files: ['src/**/*.js', 'tools/**/*.js', 'tests/**/*.js', 'scripts/**/*.js', 'prisma/**/*.js'],
    plugins: { boundaries },
    settings: {
      'boundaries/elements': elements,
      'import/resolver': { node: { extensions: ['.js'] } },
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            // npm packages and node: built-ins are always fine.
            { allow: { to: { module: { origin: ['external', 'core'] } } } },
            {
              from: { element: { type: 'shared' } },
              allow: { to: { element: { type: 'shared' } } },
            },
            {
              from: { element: { type: 'module' } },
              allow: {
                to: [
                  { element: { type: 'shared' } },
                  { element: moduleIndex },
                  // inside the same module anything goes
                  {
                    element: {
                      type: 'module',
                      captured: { name: '{{ from.element.captured.name }}' },
                    },
                  },
                ],
              },
            },
            {
              from: { element: { type: 'entry' } },
              allow: {
                to: [
                  { element: { type: 'shared' } },
                  { element: moduleIndex },
                  { element: { type: 'entry' } },
                ],
              },
            },
            {
              from: { element: { types: ['script', 'prisma'] } },
              allow: {
                to: [
                  { element: { type: 'shared' } },
                  { element: moduleIndex },
                  { element: { types: ['script', 'prisma'] } },
                ],
              },
            },
            {
              // Operator scripts such as the search benchmark may build the app itself.
              from: { element: { type: 'script' } },
              allow: { to: { element: { type: 'entry' } } },
            },
            {
              from: { element: { type: 'tool' } },
              allow: {
                to: {
                  element: { type: 'tool', captured: { tool: '{{ from.element.captured.tool }}' } },
                },
              },
            },
            // Tests may reach module internals for unit tests.
            {
              from: { element: { type: 'test' } },
              allow: { to: { element: { types: ['shared', 'module', 'entry', 'test', 'tool'] } } },
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/shared/clock.js', 'tools/**/*.js', 'tests/**/*.js', 'scripts/**/*.js'],
    rules: { 'no-restricted-properties': 'off' },
  },
];
