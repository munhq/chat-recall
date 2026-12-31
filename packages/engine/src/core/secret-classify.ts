/**
 * Secret-classification knowledge — the single source of truth for "what
 * kind of credential is this, how bad is it, and where do I rotate it?"
 *
 * Pure and self-contained ON PURPOSE: it imports nothing, so it is safe to
 * consume from the Node server (SECURITY_TASKS.md generation) AND to bundle
 * into the browser client (the Security view) without dragging Node-only
 * engine deps into either boundary.
 *
 * Keyed off the (detector, rule) pair the scanner records. `rule` is the
 * detector's own rule id (e.g. gitleaks `aws-access-token`, secretlint
 * `@secretlint/secretlint-rule-aws`); classification is rule-driven so a new
 * detector emitting a known rule name is classified without code changes.
 */

export type SecretSeverity = 'critical' | 'high' | 'medium' | 'noise';

export interface SecretType {
  /** display label (e.g. "AWS Access Token") */
  label: string;
  /** plain-English impact — what does an attacker get with this? */
  impact: string;
  /** direct link to the issuer's rotation/management console */
  rotateUrl?: string;
  /** severity tier (drives sort + colour) */
  severity: SecretSeverity;
  /** brand glyph or emoji — kept simple, no extra deps */
  glyph: string;
}

/** Map a (detector, rule) pair to security-expert metadata. */
export function classifySecret(detector: string, rule: string): SecretType {
  const r = (rule || '').toLowerCase();
  // ── CRITICAL: full-account or root-equivalent credentials ─────
  if (r.includes('private-key') || r.includes('rsa') || r === 'ssh' || r.includes('ssh')) {
    return { label: 'Private key', severity: 'critical', glyph: '🔑',
      impact: 'It opens every server that accepts this key. Replace it on each one.',
      rotateUrl: undefined };
  }
  if (r === 'aws-session-token' || r.includes('aws-session') || r === 'awssessionkey') {
    return { label: 'AWS session token', severity: 'critical', glyph: '☁️',
      impact: 'It gives access to AWS until it expires. End the session and replace the access key behind it.',
      rotateUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials' };
  }
  if (r === 'aws-access-token' || r === 'aws' || (r.includes('aws') && r.includes('secret'))) {
    return { label: 'AWS access key', severity: 'critical', glyph: '☁️',
      impact: 'It can read your files, start paid servers and change your AWS account, as far as its permissions allow.',
      rotateUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials' };
  }
  if (r.includes('kucoin')) {
    return { label: 'KuCoin API key', severity: 'critical', glyph: '💱',
      impact: 'It can place trades or move funds, depending on its permissions. Replace it now.',
      rotateUrl: 'https://www.kucoin.com/account/api' };
  }
  // ── HIGH: named live-service tokens ───────────────────────────
  if (r.includes('github')) {
    return { label: 'GitHub token', severity: 'high', glyph: '🐙',
      impact: 'It can read and change your repositories, start workflows and publish packages, as far as its permissions allow.',
      rotateUrl: 'https://github.com/settings/tokens' };
  }
  if (r === 'gitlab' || r.includes('gitlab-pat')) {
    return { label: 'GitLab token', severity: 'high', glyph: '🦊',
      impact: 'It can read and change your GitLab repositories and pipelines.',
      rotateUrl: 'https://gitlab.com/-/profile/personal_access_tokens' };
  }
  if (r === 'jwt' || r === 'JWT'.toLowerCase()) {
    return { label: 'Sign-in token (JWT)', severity: 'high', glyph: '🎫',
      impact: 'Whoever has it is signed in as its owner until it expires. End the session at the service that made it.',
      rotateUrl: undefined };
  }
  if (r.includes('slack')) {
    return { label: 'Slack token', severity: 'high', glyph: '💬',
      impact: 'It can read messages or post in your Slack.',
      rotateUrl: 'https://api.slack.com/apps' };
  }
  if (r.includes('telegram')) {
    return { label: 'Telegram bot token', severity: 'high', glyph: '📨',
      impact: 'It controls the bot: it can read and send messages in every chat of the bot. Replace it with /revoke in @BotFather.',
      rotateUrl: undefined };
  }
  if (r.includes('atlassian') || r.includes('jira') || r.includes('confluence')) {
    return { label: 'Atlassian API token', severity: 'high', glyph: '🧩',
      impact: 'It can read and change your Jira issues and Confluence pages.',
      rotateUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens' };
  }
  if (r.includes('juro')) {
    return { label: 'Juro API key', severity: 'high', glyph: '📝',
      impact: 'It can read and change your contracts in Juro. Turn it off in the Juro settings.',
      rotateUrl: undefined };
  }
  if (r === 'gcp') {
    return { label: 'Google Cloud key', severity: 'high', glyph: '🌥',
      impact: 'It can do what its service account can do in your Google Cloud project.',
      rotateUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts' };
  }
  if (r === 'nvapi') {
    return { label: 'NVIDIA API key', severity: 'high', glyph: '🟩',
      impact: 'It can use NVIDIA models on your account and use up your quota.',
      rotateUrl: 'https://build.nvidia.com/' };
  }
  if (r === 'stripe' || r.includes('stripe')) {
    return { label: 'Stripe key', severity: 'critical', glyph: '💳',
      impact: 'It can read customer data and make charges or refunds. A live key moves real money.',
      rotateUrl: 'https://dashboard.stripe.com/apikeys' };
  }
  if (r.includes('basicauth')) {
    return { label: 'User name and password', severity: 'high', glyph: '🔐',
      impact: 'It signs in to the service in the address with a user name and a password.',
      rotateUrl: undefined };
  }
  if (r === 'url-password' || r.includes('url-password')) {
    return { label: 'Password in an address', severity: 'high', glyph: '🔗',
      impact: 'The address holds a user name and a password. It opens the database, registry or service that it points to.',
      rotateUrl: undefined };
  }
  if (r === 'env-secret' || r.includes('env-secret')) {
    return { label: 'Secret from an env file', severity: 'high', glyph: '🗝',
      impact: 'It is a key, a token or a password from an environment variable. Find the service that it belongs to and replace it there.',
      rotateUrl: undefined };
  }
  // ── MEDIUM: connection strings, often legit examples ──────────
  if (r === 'postgres' || r.includes('database-connection-string') || r === 'jdbc') {
    return { label: 'Database connection string', severity: 'medium', glyph: '🛢',
      impact: 'It can read and change the database. It can also be an example or a local address, so check it first.',
      rotateUrl: undefined };
  }
  if (r === 'infura' || r === 'polygon' || r === 'alchemy') {
    return { label: 'Blockchain RPC key', severity: 'medium', glyph: '⛓',
      impact: 'It can use up the quota that you pay for.',
      rotateUrl: 'https://app.infura.io/' };
  }
  if (r === 'secret-context' || r.includes('secret-context')) {
    return { label: 'Possible secret', severity: 'medium', glyph: '🔎',
      impact: 'It stands next to a word such as "key" or "password", but its shape is not known. Check if it is real.',
      rotateUrl: undefined };
  }
  // ── NOISE: fuzzy detectors confirmed FP-prone on chat content ─
  if (r === 'generic-api-key' || r === 'curl-auth-header' || r === 'uri'
   || r === 'box' || r === 'dockerhub' || r === 'npmtoken'
   || r === 'shortcut' || r === 'privacy' || r === 'miro') {
    return { label: rule, severity: 'noise', glyph: '◇',
      impact: 'Its shape also fits ids and checksums, so it is probably not a secret.' };
  }
  return { label: rule, severity: 'medium', glyph: '◇',
    impact: 'It matches a detection rule. Check if it is real.' };
}

export function secretSeverityRank(s: SecretSeverity): number {
  return s === 'critical' ? 0 : s === 'high' ? 1 : s === 'medium' ? 2 : 3;
}
