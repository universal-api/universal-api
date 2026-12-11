import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

const eslint = new ESLint();

async function boundaryErrors(filePath, code) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((message) => message.ruleId === 'boundaries/dependencies');
}

describe('module boundaries (eslint-plugin-boundaries)', () => {
  it('fails when a module imports another module internals', async () => {
    const errors = await boundaryErrors(
      'src/modules/mapping/probe.js',
      "import { createProperty } from '../catalog/properties.js';\nexport const x = createProperty;\n",
    );
    expect(errors).toHaveLength(1);
  });

  it('allows a module to import another module index.js and shared code', async () => {
    const errors = await boundaryErrors(
      'src/modules/mapping/probe.js',
      "import * as catalog from '../catalog/index.js';\nimport { now } from '../../shared/clock.js';\nexport const x = [catalog, now];\n",
    );
    expect(errors).toHaveLength(0);
  });

  it('fails when shared imports a module or a simulator imports src', async () => {
    expect(
      await boundaryErrors(
        'src/shared/probe.js',
        "import * as catalog from '../modules/catalog/index.js';\nexport const x = catalog;\n",
      ),
    ).toHaveLength(1);
    expect(
      await boundaryErrors(
        'tools/mock-cm/probe.js',
        "import { now } from '../../src/shared/clock.js';\nexport const x = now;\n",
      ),
    ).toHaveLength(1);
  });
});
