#!/usr/bin/env node
/**
 * Mock partner command line. Talks to the mock-partner server (MOCK_PARTNER_URL, default
 * http://localhost:4002).
 *
 *   node cli.js scenario happy|retry-same-key|price-changed|reject|race|isolation|all
 *   node cli.js events [a|b]
 */
const base = process.env.MOCK_PARTNER_URL ?? 'http://localhost:4002';
const [command, arg] = process.argv.slice(2);

async function call(method, path) {
  const response = await fetch(`${base}${path}`, { method });
  const json = await response.json();
  return { ok: response.ok, json };
}

if (command === 'scenario' && arg) {
  const { json } = await call('POST', `/control/scenarios/${encodeURIComponent(arg)}`);
  const reports = json.results ?? [json];
  for (const report of reports) {
    console.log(`${report.passed ? 'PASS' : 'FAIL'}  ${report.name}`);
    for (const step of report.steps) {
      const detail = step.detail ? `  ${JSON.stringify(step.detail)}` : '';
      console.log(`  ${step.ok ? 'ok ' : 'ERR'}  ${step.step}${detail}`);
    }
  }
  process.exitCode = reports.every((r) => r.passed) ? 0 : 1;
} else if (command === 'events') {
  const { json } = await call('GET', `/control/events?partner=${arg ?? 'a'}`);
  console.log(JSON.stringify(json, null, 2));
} else {
  console.log('usage: node cli.js scenario <name|all> | events [a|b]');
  process.exitCode = 2;
}
