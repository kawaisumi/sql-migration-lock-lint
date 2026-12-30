import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../../scripts/check-authors.sh', import.meta.url));
const OWNER = { name: 'owner', email: '1+owner@users.noreply.github.com' };
const AI = { name: 'Claude', email: 'noreply@anthropic.com' };

describe('new commits never name an AI as author or co-author', () => {
  let repo: string;
  // Nothing of the settings of the machine may decide the result.
  const env = { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

  const commit = (message: string, author = OWNER, committer = OWNER) => {
    const who = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email };
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd: repo, env: { ...env, ...who } });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env }).toString().trim();
  };
  const check = (cutoff: string) => spawnSync('sh', [SCRIPT, cutoff], { cwd: repo, env }).status;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'authors-'));
    execFileSync('git', ['init', '-q'], { cwd: repo, env });
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('accepts older commits and Assisted-by', () => {
    const cutoff = commit('old\n\nCo-Authored-By: Claude <noreply@anthropic.com>', AI, AI);
    commit('new\n\nAssisted-by: Claude');
    commit('by a person\n\nCo-Authored-By: Someone <someone@example.com>');
    // People are called Claude too.
    commit('x', { name: 'Claude Dupont', email: 'claude.dupont@example.com' });
    commit('x', { name: 'Claude Aimard', email: 'claude@anthropic.community' });
    commit('x\n\nCo-Authored-By: Jean-Claude Martin <2+jcmartin@users.noreply.github.com>\nCo-Authored-By: Claude <claude@example.com>');
    expect(check(cutoff)).toBe(0);
  });

  it.each([
    ['author', () => commit('x', AI)],
    ['committer', () => commit('x', OWNER, AI)],
    ['co-author', () => commit('x\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>')],
    ['co-author without address', () => commit('x\n\nco-authored-by: claude')],
    ['bot author', () => commit('x', { name: 'claude[bot]', email: '209825114+claude[bot]@users.noreply.github.com' })],
    ['bot author with another address', () => commit('x', { name: 'claude[bot]', email: 'bot@example.com' })],
    ['author with only the address of the bot', () => commit('x', { name: 'helper', email: '209825114+claude[bot]@users.noreply.github.com' })],
    ['bot co-author', () => commit('x\n\nCo-authored-by: claude[bot] <209825114+claude[bot]@users.noreply.github.com>')],
    ['co-author with the name of a model', () => commit('x\n\nCo-authored-by: Claude Opus 5 <someone@example.com>')],
    ['second co-author', () => commit('x\n\nCo-authored-by: Someone <a@example.com>\nCo-authored-by: Claude <noreply@anthropic.com>')],
  ])('rejects an AI as %s', (_, make) => {
    const cutoff = commit('old');
    make();
    commit('later, clean');
    expect(check(cutoff)).toBe(1);
  });

  it('does not pass when the cutoff is not in the history', () => {
    commit('x');
    expect(check('0'.repeat(40))).toBe(2);
  });
});
