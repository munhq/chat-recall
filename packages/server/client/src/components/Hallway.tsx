// The frame of a page outside the app: sign-in, approval, first steps.
import type { ReactNode } from 'react';
import { useDocumentScroll } from '../hooks/useDocumentScroll';
import { Logo } from './primitives';

export default function Hallway({ title, lead, wide, children, foot, 'data-testid': testId }: {
  title: string; lead?: ReactNode; wide?: boolean; children?: ReactNode; foot?: ReactNode; 'data-testid'?: string;
}) {
  useDocumentScroll();
  return (
    <main className="cr-hall" data-wide={wide || undefined} data-testid={testId}>
      <a className="cr-hall-brand" href="/"><Logo size={26} />Chat Recall</a>
      <section className="cr-hall-in"><h1>{title}</h1>{lead && <p className="cr-hall-lead">{lead}</p>}{children}</section>
      {foot && <div className="cr-hall-foot">{foot}</div>}
    </main>
  );
}
