import { useEffect, useRef, useState } from 'react';
import { getSessionUser, isCloud, logout } from '../services/auth';
import { getMe } from '../services/api';
import { Avatar } from './primitives';

/**
 * The avatar at the top right. In the hosted edition it opens a menu with the
 * account and the sign-out. A self-hosted server has no session to end, so
 * there it is a plain link to Account.
 */
export default function UserMenu({ onAccount }: { onAccount: () => void }) {
  const [email, setEmail] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isCloud()) return;
    void getSessionUser().then((s) => setName(s?.name ?? ''));
    void getMe().then((me) => setEmail(me.user?.email ?? null)).catch(() => {});
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!isCloud()) {
    return (
      <button type="button" className="cr-iconbtn cr-topbar-avatar" onClick={onAccount} aria-label="Account" title="Account" style={{ width: 40, height: 40 }}>
        <Avatar name="User" size={34} />
      </button>
    );
  }

  return (
    <div ref={boxRef} className="cr-usermenu" data-testid="user-menu">
      <style>{MENU_CSS}</style>
      <button
        className="cr-iconbtn cr-topbar-avatar cr-usermenu-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={email || 'Account'}
        aria-label={email ? `Account of ${email}` : 'Account'}
        data-testid="user-menu-trigger"
      >
        <Avatar name={name || email || 'User'} size={34} />
      </button>

      {open && (
        <div className="cr-usermenu-pop" role="menu" aria-label="Account">
          {email && <div className="cr-usermenu-who" title={email}>{email}</div>}
          <button
            type="button"
            role="menuitem"
            className="cr-usermenu-item"
            onClick={() => { setOpen(false); onAccount(); }}
            data-testid="user-menu-account"
          >
            Account
          </button>
          <button
            type="button"
            role="menuitem"
            className="cr-usermenu-item danger"
            onClick={() => logout()}
            data-testid="user-menu-signout"
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

const MENU_CSS = `
.cr-usermenu { position: relative; display: inline-flex; }
.cr-usermenu-trigger { width: 40px; height: 40px; }
.cr-usermenu-pop { position: absolute; top: calc(100% + 8px); right: 0; width: 260px; z-index: 60;
  background: var(--cr-ink-1); border-radius: var(--cr-radius-lg); padding: 8px; box-shadow: var(--cr-float); }
.cr-usermenu-who { padding: 8px 12px 10px; font-size: 14px; color: var(--cr-fg-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cr-usermenu-item { display: block; width: 100%; min-height: 44px; padding: 0 12px; text-align: left; border: 0;
  border-radius: var(--cr-radius-sm); background: none; color: var(--cr-fg-1); font-size: 15px; font-weight: 550; cursor: pointer; }
.cr-usermenu-item:hover { background: var(--cr-ink-2); }
.cr-usermenu-item.danger { color: var(--cr-err-500); }
`;
