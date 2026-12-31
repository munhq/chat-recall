// The secrets of one conversation: which ones, where, and what to do.
import React, { useState } from 'react';
import type { SessionSecretsResponse } from '../services/api';
import { secretName, tail } from '../utils/secret-words';
import { Button, Plate } from './primitives';

export interface LeakedSecret {
  line: number;
  rules: string[];
  previews: string[];
  /** How many other conversations hold the same value. */
  elsewhere: number;
}

/** One entry for each transcript line. Two detectors can name the same value. */
export function leakedSecrets(data: SessionSecretsResponse | null): LeakedSecret[] {
  const lines = new Map<number, LeakedSecret>();
  for (const f of Object.values(data?.byDetector ?? {}).flat()) {
    const e = lines.get(f.line) ?? { line: f.line, rules: [], previews: [], elsewhere: 0 };
    if (!e.rules.includes(f.rule)) e.rules.push(f.rule);
    if (!e.previews.includes(f.preview)) e.previews.push(f.preview);
    e.elsewhere = Math.max(e.elsewhere, f.crossSessionCount || 0);
    lines.set(f.line, e);
  }
  return [...lines.values()].sort((a, b) => b.elsewhere - a.elsewhere || a.line - b.line);
}

function fixPrompt(rows: LeakedSecret[]): string {
  const list = rows.map((r, i) =>
    `${i + 1}. ${r.rules.join(', ')} (ends in ${tail(r.previews[0] || '')}), transcript line ${r.line}${r.elsewhere > 0 ? `, also in ${r.elsewhere} other conversation(s)` : ''}`).join('\n');
  return `These credentials leaked in one of my AI coding sessions. For each one: find where it lives (env file, config, secret manager, CI/CD variable), revoke it at the source, issue a replacement, update every reference, and confirm that the old value no longer works. Do not print the new secret in the chat.\n\nLeaked (${rows.length}):\n${list}`;
}

export default function ConversationSecurity({ data, loading, error, onOpenLine, onManage }: {
  data: SessionSecretsResponse | null; loading: boolean; error: string | null; onOpenLine: (line: number) => void; onManage?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  if (loading) return <p className="cr-cv-quiet">Loading…</p>;
  if (error) return <p className="cr-cv-quiet">The findings did not load: {error}</p>;
  const rows = leakedSecrets(data);
  if (rows.length === 0) return <p className="cr-cv-quiet">No secret was found in this conversation.</p>;

  const copy = () => navigator.clipboard.writeText(fixPrompt(rows)).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  });
  return (
    <div className="cr-cv-stack" data-testid="conversation-security">
      <Plate title={`${rows.length} leaked ${rows.length === 1 ? 'secret' : 'secrets'}`}>
        <p className="cr-cv-reason">Replace each one where it was made, then turn the old one off.</p>
        <div className="cr-cv-actions">
          {onManage && <Button variant="primary" onClick={onManage}>Manage in Security</Button>}
          <Button icon={copied ? 'check' : undefined} onClick={copy}>{copied ? 'Copied' : 'Copy a prompt that fixes them'}</Button>
        </div>
        <ul className="cr-rows">
          {rows.map((r) => (
            <li key={r.line}>
              <button type="button" className="cr-row" onClick={() => onOpenLine(r.line)}>
                <b>{r.rules.map(secretName).join(', ')}</b>
                <span className="cr-link">Open line {r.line}</span>
                <small>Ends in {r.previews.map(tail).join(', ')}</small>
                <small>{r.elsewhere > 0 ? `also in ${r.elsewhere} other ${r.elsewhere === 1 ? 'conversation' : 'conversations'}` : ''}</small>
              </button>
            </li>
          ))}
        </ul>
      </Plate>
    </div>
  );
}
