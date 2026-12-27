import { beforeAll, describe, expect, it } from 'vitest';
import { initialize, lint, ruleCatalog } from '../src/index.js';
import { loadFixtures } from './helpers.js';

beforeAll(initialize);
const fixtures = loadFixtures();

describe('fixtures', () => {
  it.each(fixtures.map((f) => [f.name, f] as const))('%s', (_, f) => {
    const { diagnostics } = lint(f.sql, f.options);
    expect(diagnostics.map((d) => `${d.line} ${d.ruleId}`).sort()).toEqual(f.expected);
    expect(diagnostics.map((d) => `${d.line} ${d.ruleId} ${d.severity}`)).toEqual(expect.arrayContaining(f.severities));
  });
});

describe('rule matrix', () => {
  const rules = ruleCatalog.filter((r) => r.id.includes('/'));
  it('covers the 15 rules', () => expect(rules).toHaveLength(15));
  it.each(rules.map((r) => r.id))('%s has at least 2 unsafe and 2 safe cases', (id) => {
    expect(fixtures.flatMap((f) => f.expected).filter((e) => e.endsWith(` ${id}`)).length).toBeGreaterThanOrEqual(2);
    expect(fixtures.flatMap((f) => f.ok).filter((r) => r === id).length).toBeGreaterThanOrEqual(2);
  });
});
