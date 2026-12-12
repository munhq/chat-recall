/**
 * The judge of `chat-recall scan`: a placeholder is no key, a bare 40-character value is an AWS
 * secret only near an AWS key ID or variable name, and a vendor rule is kept as it is. The values
 * here are made up for the test.
 */
import { describe, test, expect } from 'vitest';
import { isPlaceholderValue, judgeScanFinding } from './scan-confidence.js';
import { scanTextForFindings } from './secret-redactor.js';

const BARE = 'Q7xr2LmN9pVt4KsW8bYc3HdF6gJz1RqT5uAe0iOn';

describe('isPlaceholderValue', () => {
  test.each(['<password>', '${API_TOKEN}', 'your-api-key-here', 'sk-proj-...abcd', 'pw123456789x', 'hunter2', 'aaaaaaaaaaaa', 'REPLACE_WITH_KEY'])('%s is a placeholder', (v) => {
    expect(isPlaceholderValue(v)).toBe(true);
  });
  test('a random value is no placeholder, also with a JSON escape after it', () => {
    expect(isPlaceholderValue('Q7xr2LmN9pVt4KsW')).toBe(false);
    expect(isPlaceholderValue('Q7xr2LmN9pVt4KsW\\n')).toBe(false);
  });
});

describe('judgeScanFinding', () => {
  const judge = (rule: string, text: string, secret = BARE) => judgeScanFinding({ rule, secret, text, at: text.indexOf(secret) });

  test('a bare 40-character value with no AWS anchor is unconfirmed', () => {
    expect(judge('aws-secret-key', `the id is ${BARE} in the log`)).toBe('unconfirmed');
  });
  test('an AWS key ID or the AWS variable name near the value confirms it', () => {
    expect(judge('aws-secret-key', `id AKIAQ7XR2LMN9PVT4KSW secret ${BARE}`)).toBe('keep');
    expect(judge('aws-secret-key', `aws_secret_access_key = ${BARE}`)).toBe('keep');
  });
  test('an AWS key ID far from the value does not confirm it', () => {
    expect(judge('aws-secret-key', `AKIAQ7XR2LMN9PVT4KSW${' '.repeat(400)}${BARE}`)).toBe('unconfirmed');
  });
  test('a secret-context match is unconfirmed, and a placeholder of any generic rule is dropped', () => {
    expect(judge('secret-context', `token ${BARE}`)).toBe('unconfirmed');
    expect(judge('env-secret', 'API_KEY=your-api-key-here', 'your-api-key-here')).toBe('drop');
  });
  test('a vendor rule is kept', () => {
    expect(judge('github-pat', 'x', 'ghp_placeholder')).toBe('keep');
  });
});

describe('scanTextForFindings with a judge', () => {
  test('the judge drops a placeholder and marks an unconfirmed value; with no judge both report', () => {
    const text = `API_KEY=your-api-key-here\nvalue ${BARE}\n`;
    const judged = scanTextForFindings(text, { judge: judgeScanFinding });
    expect(judged.find((f) => f.rule === 'env-secret')).toBeUndefined();
    expect(judged.find((f) => f.rule === 'aws-secret-key')?.unconfirmed).toBe(true);
    const plain = scanTextForFindings(text);
    expect(plain.find((f) => f.rule === 'env-secret')).toBeDefined();
    expect(plain.every((f) => f.unconfirmed === undefined)).toBe(true);
  });
});
