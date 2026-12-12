/**
 * How sure `chat-recall scan` is that a match of the builtin rules is a credential.
 *
 * The redactor hides every match, because a hidden false match costs nothing. The scan reports
 * each match to a person, so it keeps only the matches that hold a key:
 *
 * - `drop`: the value is a placeholder (`<password>`, `${TOKEN}`, `your-api-key`, `...`,
 *   `123456789`), so it is no credential.
 * - `unconfirmed`: only the length or a nearby word says "key". A bare 40-character value with no
 *   AWS key ID and no AWS variable name near it, and every `secret-context` match, are of this
 *   kind. The scan counts them, and lists them with `--all`.
 * - `keep`: the rule matched the shape of a known credential.
 *
 * The judge reads the raw value at the place of the match. It returns a verdict only, and the
 * value goes nowhere.
 */

export type ScanVerdict = 'keep' | 'unconfirmed' | 'drop';

/** The rules that match a generic shape. A vendor rule (`ghp_`, `sk_live_`, `AKIA`) is kept as it is. */
const GENERIC_RULES = new Set(['env-secret', 'url-password', 'auth-header', 'npmrc-auth', 'aws-secret-key', 'secret-context']);

/** Characters of a template, a shell variable, a mask or an elision. */
const PLACEHOLDER_CHARS = /[<>{}$`*]|\.\.\./;
/** Words that docs, examples and prompts put in the place of a credential. */
const PLACEHOLDER_WORDS = /your|example|sample|dummy|placeholder|change_?me|redacted|xxxx|password|passwd|secret|token|api[_-]?key|fake|replace|insert/i;
/** Runs that a person types for a stand-in value. */
const PLACEHOLDER_RUNS = /0123456|123456789|abcdefg/i;
/** An AWS key ID or the name of the AWS secret variable: the evidence that a 40-character value is an AWS secret. */
const AWS_ANCHOR = /(?:AKIA|ASIA)[A-Z0-9]{16}|secret_?access_?key|aws_?secret/i;
/** How far from the value an AWS anchor counts, in characters, on each side. */
const AWS_ANCHOR_WINDOW = 300;

/**
 * True when `value` is a stand-in for a credential. The value is cut at its first backslash: in a
 * JSONL transcript `\n` and `\"` are two characters, and the rules of the redactor read them as
 * part of the value.
 */
export function isPlaceholderValue(value: string): boolean {
  const v = value.split('\\')[0] ?? '';
  if (v.length < 8) return true;
  if (PLACEHOLDER_CHARS.test(v) || PLACEHOLDER_WORDS.test(v) || PLACEHOLDER_RUNS.test(v)) return true;
  return new Set(v).size < 6;
}

/** The verdict on one match: its rule, its raw value, and the text and offset it was found at. */
export function judgeScanFinding(f: { rule: string; secret: string; text: string; at: number }): ScanVerdict {
  if (!GENERIC_RULES.has(f.rule)) return 'keep';
  if (isPlaceholderValue(f.secret)) return 'drop';
  if (f.rule === 'secret-context') return 'unconfirmed';
  if (f.rule === 'aws-secret-key') {
    const from = Math.max(0, f.at - AWS_ANCHOR_WINDOW);
    const around = f.text.slice(from, f.at + f.secret.length + AWS_ANCHOR_WINDOW);
    return AWS_ANCHOR.test(around) ? 'keep' : 'unconfirmed';
  }
  return 'keep';
}
