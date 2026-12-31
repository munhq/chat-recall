import { daysLeft, planName } from '../utils/plan-words';
import React, { useState } from 'react';
import UserMenu from './UserMenu';
import { IconButton, Input, Logo } from './primitives';
import { getEntitlement } from '../services/api';

type NavView = 'home' | 'projects' | 'search' | 'memory' | 'toolkit' | 'security' | 'settings' | 'account' | 'connect' | 'admin';

interface TopBarProps {
  setView: (v: NavView) => void;
  /** Views this deployment supports (/api/capabilities). Absent = all. */
  enabledViews?: Set<string>;
  query: string;
  setQuery: (q: string) => void;
  searchRef?: React.RefObject<HTMLInputElement | null>;
  onSearch?: (q: string) => void;
  /** Re-fetch the current view's data + freshness (the "Refresh index" button). */
  onRefresh?: () => void;
}

export default function TopBar({ setView, enabledViews, query, setQuery, searchRef, onSearch, onRefresh }: TopBarProps) {
  const [theme, setTheme] = useState(() =>
    document.documentElement.getAttribute('data-theme') || 'dark'
  );
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState('');
  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    onRefresh?.();
    window.setTimeout(() => {
      setRefreshing(false);
      setRefreshMsg('Data refreshed');
    }, 900);
  };

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    const killer = document.createElement('style');
    killer.textContent = '*,*::before,*::after{transition:none !important;animation:none !important}';
    document.head.appendChild(killer);
    setTheme(next);
    if (next === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    try { localStorage.setItem('cr-theme', next); } catch (e) {}
    requestAnimationFrame(() => requestAnimationFrame(() => killer.remove()));
  };

  return (
    <header className="cr-topbar">
      <div className="cr-sr-only" role="status" aria-live="polite">{refreshMsg}</div>
      <button
        type="button"
        className="cr-topbar-brand"
        onClick={() => setView('home')}
        data-testid="brand"
        aria-label="Chat Recall, go to Home"
        title={`build ${typeof __BUILD_STAMP__ !== 'undefined' ? __BUILD_STAMP__ : 'dev'}`}
      >
        <Logo size={30} />
        <span className="cr-topbar-brand-text">Chat Recall</span>
      </button>

      <form
        className="cr-topbar-search"
        role="search"
        onSubmit={(e) => { e.preventDefault(); if (query.trim()) onSearch?.(query); }}
      >
        <Input
          icon="search"
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search conversations and notes"
          aria-label="Search conversations and notes"
          enterKeyHint="search"
          title='"Two words" finds the exact phrase. +word must be in the result.'
          onClear={query ? () => setQuery('') : undefined}
          kbd="⌘K"
          data-testid="search-input"
        />
        <button type="submit" className="cr-sr-only" data-testid="search-button" disabled={!query.trim()}>Search</button>
      </form>

      <div className="cr-topbar-actions">
        <span className="cr-topbar-plan"><PlanChip onOpenAccount={() => setView('account')} enabledViews={enabledViews} /></span>
        <IconButton
          icon="refresh"
          title="Load the newest data"
          aria-label="Load the newest data"
          disabled={refreshing}
          onClick={handleRefresh}
          className={`cr-topbar-action-refresh${refreshing ? ' cr-spin' : ''}`}
        />
        <IconButton
          icon={theme === 'dark' ? 'sun' : 'moon'}
          title={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'}
          aria-label={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'}
          onClick={toggleTheme}
          className="cr-topbar-action-theme"
        />
        <UserMenu onAccount={() => setView('account')} />
      </div>
    </header>
  );
}

/** The plan of this account. It opens the Account page. */
function PlanChip({ onOpenAccount, enabledViews }: { onOpenAccount: () => void; enabledViews?: Set<string> }) {
  const [label, setLabel] = React.useState<string | null>(null);
  const [tone, setTone] = React.useState<'trial' | 'free' | 'paid'>('paid');
  React.useEffect(() => {
    getEntitlement()
      .then((e) => {
        if (!e.billingEnabled) return;                      // self-host: no plans to state
        if (e.onTrial && e.entitled !== false) {
          setTone('trial');
          setLabel(e.trialDaysLeft != null ? `Trial, ${daysLeft(e.trialDaysLeft)}` : 'Trial');
        } else if (e.entitled === false) {
          setTone('free');
          setLabel('Free');
        } else {
          setTone('paid');
          setLabel(planName(e));
        }
      })
      .catch(() => { /* unknown state: show nothing rather than a guess */ });
  }, []);
  if (!label) return null;
  const clickable = !enabledViews || enabledViews.has('account');
  return (
    <button
      type="button"
      data-testid="plan-chip"
      className="cr-btn"
      data-size="sm"
      data-variant={tone === 'free' ? 'outline' : 'secondary'}
      onClick={clickable ? onOpenAccount : undefined}
      title={clickable ? 'Your plan. Opens Account.' : 'Your plan'}
    >
      {label}
    </button>
  );
}
