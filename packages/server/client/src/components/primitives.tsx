// Chat Recall — shared parts. The look comes from the tokens and classes in
// index.css.
import React, { useEffect, useRef, useState } from 'react';
import { TOOL_MAP } from '../services/tools';
import { copyText } from '../utils/copy';

// ────────────────────────────── Icon ──────────────────────────────
const ICONS: Record<string, string> = {
  search: 'M21 21l-4.35-4.35M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15z',
  x: 'M18 6L6 18M6 6l12 12',
  plus: 'M12 5v14M5 12h14',
  chevronRight: 'M9 18l6-6-6-6',
  chevronLeft:  'M15 18l-6-6 6-6',
  chevronDown:  'M6 9l6 6 6-6',
  arrowUp: 'M12 19V5M5 12l7-7 7 7',
  arrowDown: 'M12 5v14M19 12l-7 7-7-7',
  refresh: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5',
  filter: 'M22 3H2l8 9.46V19l4 2v-8.54L22 3z',
  clock: 'M12 6v6l4 2M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v11z',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10z',
  brain: 'M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2zM14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2z',
  chart: 'M3 3v18h18M7 16l4-8 4 4 4-6',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  sparkle: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3zM19 14l.75 2.25L22 17l-2.25.75L19 20l-.75-2.25L16 17l2.25-.75L19 14z',
  zap: 'M13 2L3 14h8l-1 8 10-12h-8l1-8z',
  check: 'M20 6L9 17l-5-5',
  trash: 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6M10 11v6M14 11v6',
  arrowRight: 'M5 12h14M12 5l7 7-7 7',
  more: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6',
  book: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  terminal: 'M4 17l6-6-6-6M12 19h8',
  laptop: 'M5 16V6a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v10M2 19h20',
  code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
  home: 'M3 9.5L12 3l9 6.5V21a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1V9.5z',
  tag: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82zM7 7h.01',
  database: 'M12 8c4.97 0 9-1.57 9-3.5S16.97 1 12 1 3 2.57 3 4.5 7.03 8 12 8zM3 4.5v15C3 21.43 7.03 23 12 23s9-1.57 9-3.5v-15M3 12c0 1.93 4.03 3.5 9 3.5s9-1.57 9-3.5',
  sun: 'M12 3v2M12 19v2M5.64 5.64l1.41 1.41M16.95 16.95l1.41 1.41M3 12h2M19 12h2M5.64 18.36l1.41-1.41M16.95 7.05l1.41-1.41M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  menu: 'M3 6h18M3 12h18M3 18h18',
  document: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zM14 2v6h6M16 13H8M16 17H8M10 9H8',
  cloud: 'M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  server: 'M2 17h20M2 12h20M2 7h20M2 17a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10z',
  edit: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z',
  key: 'M15.5 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM13.7 7.8L3 18.5V21h2.5l1.5-1.5V17h2.5v-2.5H12l1.7-1.7',
  users: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  link: 'M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5',
};

interface IconProps extends React.SVGProps<SVGSVGElement> {
  name: string;
  size?: number;
  strokeWidth?: number;
}

export function Icon({ name, size = 16, strokeWidth = 1.75, style, ...rest }: IconProps) {
  const d = ICONS[name];
  if (!d) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0, ...style }}
      {...rest}
    >
      <path d={d} />
    </svg>
  );
}

// ────────────────────────────── pressableProps ──────────────────────────────
/**
 * Keyboard-accessible click props for interactive elements that can't be a
 * real <button> for layout reasons (list rows, cards). Adds role="button",
 * tab focus and Enter/Space activation to match native button semantics.
 */
export function pressableProps(onActivate: () => void): {
  role: 'button';
  tabIndex: number;
  onClick: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
} {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onActivate();
      }
    },
  };
}

// ────────────────────────────── Kbd ──────────────────────────────
interface KbdProps {
  children: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
}

export function Kbd({ children, style, className }: KbdProps) {
  return (
    <kbd
      className={className}
      style={{
        display: 'inline-flex', alignItems: 'center', height: 24, padding: '0 8px',
        background: 'var(--cr-ink-2)', borderRadius: 'var(--cr-radius-xs)',
        fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--cr-fg-3)',
        ...style,
      }}
    >
      {children}
    </kbd>
  );
}

// ────────────────────────────── Chip / Badge ──────────────────────────────
interface ChipProps {
  children: React.ReactNode;
  kind?: 'neutral' | 'mono' | 'brand' | 'ok' | 'warn' | 'err' | 'info';
  icon?: string;
  size?: 'sm' | 'md';
  style?: React.CSSProperties;
  className?: string;
}

export function Chip({ children, kind = 'neutral', icon, size = 'md', style, className }: ChipProps) {
  return (
    <span className={className ? `cr-chip ${className}` : 'cr-chip'} data-kind={kind} data-size={size} style={style}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </span>
  );
}

// ────────────────────────────── ToolBadge ──────────────────────────────
interface ToolBadgeProps {
  tool: string;
  size?: 'sm' | 'md';
}

export function ToolBadge({ tool, size = 'md' }: ToolBadgeProps) {
  const def = (TOOL_MAP as Record<string, { color: string; surf: string; label: string }>)[tool];
  if (!def) return null;
  return (
    <span className="cr-chip" data-size={size} style={{ background: def.surf, color: def.color }}>
      {def.label}
    </span>
  );
}

// ────────────────────────────── SourceBadge ──────────────────────────────
interface SourceBadgeProps {
  source: string;
  size?: 'sm' | 'md';
}

const SOURCE_KINDS: Record<string, { icon: string; label: string }> = {
  session: { icon: 'message', label: 'Session' },
  plan: { icon: 'check', label: 'Plan' },
  task: { icon: 'zap', label: 'Task' },
  claude_md: { icon: 'file', label: 'CLAUDE.md' },
  history: { icon: 'terminal', label: 'History' },
  paste: { icon: 'tag', label: 'Paste' },
  diary: { icon: 'book', label: 'Diary' },
};

export function SourceBadge({ source, size = 'md' }: SourceBadgeProps) {
  const info = SOURCE_KINDS[source];
  if (!info) return null;
  return <Chip icon={info.icon} size={size}>{info.label}</Chip>;
}

// ────────────────────────────── Avatar (monogram) ──────────────────────────────
interface AvatarProps {
  name: string;
  size?: number;
}

const AVATAR_TONES = ['claude', 'opencode', 'codex', 'agy', 'cursor', 'pi'];

export function Avatar({ name, size = 28 }: AvatarProps) {
  const initials = (name || '?')
    .split(/[\s\-\/_]/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0].toUpperCase())
    .join('');
  const tone = AVATAR_TONES[(name || '').length % AVATAR_TONES.length];
  return (
    <span
      style={{
        width: size, height: size, borderRadius: '50%', flexShrink: 0,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        background: `var(--cr-tool-${tone}-surf)`, color: `var(--cr-tool-${tone})`,
        fontSize: Math.max(13, Math.round(size * 0.4)), fontWeight: 700,
      }}
    >
      {initials}
    </span>
  );
}

// ────────────────────────────── Logo ──────────────────────────────
interface LogoProps {
  size?: number;
}

export function Logo({ size = 24 }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect width="32" height="32" rx="8" fill="var(--cr-brand-500)" />
      <path d="M7 7h4c3.5 0 3.5 9 7 9M7 16h18M7 25h4c3.5 0 3.5-9 7-9" fill="none" stroke="var(--cr-on-brand)" strokeWidth="3.4" strokeLinecap="round" />
    </svg>
  );
}

// ────────────────────────────── Button ──────────────────────────────
interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: string;
  iconRight?: string;
}

export function Button({ variant = 'secondary', size = 'md', icon, iconRight, children, className, ...rest }: ButtonProps) {
  const iconSize = size === 'sm' ? 15 : 17;
  return (
    <button className={className ? `cr-btn ${className}` : 'cr-btn'} data-variant={variant} data-size={size} {...rest}>
      {icon && <Icon name={icon} size={iconSize} />}
      {children}
      {iconRight && <Icon name={iconRight} size={iconSize} />}
    </button>
  );
}

// ────────────────────────────── IconButton ──────────────────────────────
interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string;
  size?: number;
}

/** `size` is the drawn size. The style sheet widens the target to 44px. */
export function IconButton({ icon, size = 40, style, className, ...rest }: IconButtonProps) {
  return (
    <button
      className={className ? `cr-iconbtn ${className}` : 'cr-iconbtn'}
      style={{ width: size, height: size, ...style }}
      {...rest}
    >
      <Icon name={icon} size={Math.max(16, Math.round(size * 0.5))} />
    </button>
  );
}

// ────────────────────────────── SegmentedControl ──────────────────────────────
interface SegmentedControlProps {
  options: Array<{ value: string; label: string; icon?: string }>;
  value: string;
  onChange: (v: string) => void;
  size?: 'sm' | 'md';
  /** What the choice sets, for a screen reader. */
  label?: string;
}

/** One choice of two to four that changes the scope of the page. */
export function SegmentedControl({ options, value, onChange, size = 'md', label }: SegmentedControlProps) {
  return (
    <div className="cr-segmented" data-size={size} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.icon && <Icon name={o.icon} size={16} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A row of views of the same thing. It scrolls sideways on a phone. */
export function Tabs({ options, value, onChange, label }: SegmentedControlProps) {
  const row = useRef<HTMLDivElement | null>(null);
  // Bring the selected view into the row. Only the row moves, never the page.
  useEffect(() => {
    const el = row.current;
    const on = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && on) el.scrollLeft = on.offsetLeft - (el.clientWidth - on.offsetWidth) / 2;
  }, [value]);
  return (
    <div ref={row} className="cr-tabs cr-hscroll" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.icon && <Icon name={o.icon} size={16} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ────────────────────────────── Input ──────────────────────────────
interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  /** An icon says what the field is for, so there is no default. */
  icon?: string;
  onClear?: () => void;
  kbd?: string;
  inputSize?: 'sm' | 'md' | 'lg';
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ value, icon, onClear, kbd, inputSize = 'md', style, className, ...rest }, ref) => {
    const clearable = Boolean(value && onClear);
    return (
      <div
        className="cr-field"
        data-size={inputSize}
        data-icon={icon ? '' : undefined}
        data-tail={clearable || (!value && kbd) ? '' : undefined}
        style={style}
      >
        {icon && <Icon name={icon} size={18} />}
        <input ref={ref} value={value} {...rest} className={className ? `cr-input-el ${className}` : 'cr-input-el'} />
        {clearable && <IconButton type="button" icon="x" size={32} onClick={onClear} aria-label="Clear" />}
        {!value && kbd && <Kbd className="cr-kbd-hint" style={{ position: 'absolute', right: 11 }}>{kbd}</Kbd>}
      </div>
    );
  }
);

// ────────────────────────────── Balloon ──────────────────────────────
// A number that another part of the screen refers to.
interface BalloonProps {
  n: number | string;
  tone?: 'brand' | 'ok' | 'warn' | 'err' | 'info';
  size?: 'md' | 'lg';
  style?: React.CSSProperties;
}

export function Balloon({ n, tone = 'brand', size = 'md', style }: BalloonProps) {
  return (
    <span
      className={size === 'lg' ? 'cr-balloon cr-balloon-lg' : 'cr-balloon'}
      style={{ ['--cr-bl' as string]: `var(--cr-${tone}-500)`, ['--cr-bl-surf' as string]: `var(--cr-${tone}-surf)`, ...style }}
    >
      {n}
    </span>
  );
}

// ────────────────────────────── Page ──────────────────────────────
interface PageProps {
  title: React.ReactNode;
  /** One sentence, only when the title and the content do not say it. */
  lead?: React.ReactNode;
  /** The control that sets the scope of the whole page. */
  tools?: React.ReactNode;
  /** A reading column for forms and single lists. */
  narrow?: boolean;
  children?: React.ReactNode;
  'data-testid'?: string;
}

/** A scrolling page: its name, its scope control, then its panels. */
export function Page({ title, lead, tools, narrow, children, 'data-testid': testId }: PageProps) {
  return (
    <div className="cr-page" data-testid={testId}>
      <div className="cr-page-in" data-narrow={narrow ? '' : undefined}>
        <header className="cr-page-top">
          <div style={{ minWidth: 0 }}>
            <h1>{title}</h1>
            {lead && <p>{lead}</p>}
          </div>
          {tools}
        </header>
        {children}
      </div>
    </div>
  );
}

// ────────────────────────────── Plate ──────────────────────────────
// A panel: a name, its own controls, its content, and a caption that states the
// limit of what it shows.
interface PlateProps {
  title?: React.ReactNode;
  /** A number, when something else on the screen refers to this panel. */
  no?: number | string;
  tone?: BalloonProps['tone'];
  tools?: React.ReactNode;
  caption?: React.ReactNode;
  /** The content is a table, a list or a chart that owns its edges. */
  flush?: boolean;
  children?: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
  id?: string;
  /** A handle for a test or for the capture script of the marketing site. */
  'data-testid'?: string;
}

export function Plate({ title, no, tone, tools, caption, flush, children, style, className, id, 'data-testid': testId }: PlateProps) {
  return (
    <section id={id} className={className ? `cr-plate ${className}` : 'cr-plate'} style={style} data-testid={testId}>
      {(title || tools || no !== undefined) && (
        <div className="cr-plate-h">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            {no !== undefined && <Balloon n={no} tone={tone} />}
            {title && <h2 className="cr-plate-t">{title}</h2>}
          </span>
          {tools && <span className="cr-plate-tools">{tools}</span>}
        </div>
      )}
      {children !== undefined && children !== null && (
        <div className={flush ? 'cr-plate-b-flush' : 'cr-plate-b'}>{children}</div>
      )}
      {caption && <div className="cr-plate-cap">{caption}</div>}
    </section>
  );
}

// ────────────────────────────── Schedule ──────────────────────────────
// Rows with columns that line up. Each table and each list of records uses it.
export type ScheduleCol = {
  key: string;
  head?: React.ReactNode;
  /** `pn` part name · `val` measured value · `no` number · `cmd` command · `rt` right-aligned. */
  kind?: 'pn' | 'val' | 'val-q' | 'no' | 'cmd' | 'rt';
  width?: string;
  /** Dropped below 768px instead of forcing the whole schedule to pan. */
  optional?: boolean;
  /** In a stacked schedule, this cell takes a line of its own. */
  wide?: boolean;
};

export type ScheduleRow = {
  id: string;
  cells: Record<string, React.ReactNode>;
  /** A heading inside the table. */
  group?: boolean;
  onSelect?: () => void;
  current?: boolean;
  style?: React.CSSProperties;
};

interface ScheduleProps {
  caption?: React.ReactNode;
  cols: ScheduleCol[];
  rows: ScheduleRow[];
  /** Shown in place of the body when there is nothing to list. */
  empty?: React.ReactNode;
  /** Let a wide schedule pan inside its own frame instead of squeezing columns. */
  scroll?: boolean;
  /** Below 640px, a row becomes a stacked block instead of six squeezed columns.
   *  The wide screens keep the table. Only for a schedule whose cells survive
   *  without a header row: each cell carries its head as a `data-label`. */
  stack?: boolean;
  style?: React.CSSProperties;
  className?: string;
}

export function Schedule({ caption, cols, rows, empty, scroll, stack, style, className }: ScheduleProps) {
  const table = (
    <table
      className={['cr-schedule', stack ? 'cr-sched-stack' : '', className ?? ''].filter(Boolean).join(' ')}
    >
      {cols.some((c) => c.head !== undefined) && (
        <thead>
          <tr>
            {cols.map((c) => (
              <th
                key={c.key}
                className={[c.kind === 'val' || c.kind === 'cmd' || c.kind === 'rt' ? 'rt' : '', c.optional ? 'opt' : ''].filter(Boolean).join(' ') || undefined}
                style={c.width ? { width: c.width } : undefined}
              >
                {c.head}
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {rows.length === 0 && empty !== undefined ? (
          <tr className="empty">
            <td colSpan={cols.length}>{empty}</td>
          </tr>
        ) : (
          rows.map((r) =>
            r.group ? (
              <tr key={r.id} className="grp">
                <td colSpan={cols.length}>{r.cells[cols[0].key]}</td>
              </tr>
            ) : (
              <tr
                key={r.id}
                aria-current={r.current ? 'true' : undefined}
                style={r.style}
                {...(r.onSelect ? pressableProps(r.onSelect) : {})}
              >
                {cols.map((c) => (
                  <td
                    key={c.key}
                    className={[c.kind || '', c.optional ? 'opt' : '', c.wide ? 'wide' : ''].filter(Boolean).join(' ') || undefined}
                    data-label={typeof c.head === 'string' ? c.head : undefined}
                  >
                    {r.cells[c.key]}
                  </td>
                ))}
              </tr>
            )
          )
        )}
      </tbody>
    </table>
  );
  return (
    <section className="cr-sched" style={style}>
      {caption && <h2 className="cr-sched-cap">{caption}</h2>}
      {scroll ? <div className="cr-sched-scroll">{table}</div> : table}
    </section>
  );
}

// ────────────────────────────── Note ──────────────────────────────
// A command to copy, or a limit beside the claim it limits.
interface NoteProps {
  title?: React.ReactNode;
  /** A shell command, with a copy control. */
  cmd?: string;
  children?: React.ReactNode;
  /** The last line: the caveat, the limit, the "what this costs". */
  footer?: React.ReactNode;
  style?: React.CSSProperties;
  className?: string;
}

export function Note({ title, cmd, children, footer, style, className }: NoteProps) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={className ? `cr-note ${className}` : 'cr-note'} style={style}>
      {title && (
        <div className="cr-note-h">
          <span className="cr-annot">{title}</span>
        </div>
      )}
      {cmd && (
        <div className="cr-note-b">
          <code>{cmd}</code>
          <button
            type="button"
            data-copied={copied ? '' : undefined}
            onClick={() => {
              void copyText(cmd).then((ok) => {
                if (!ok) return;
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1600);
              });
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
      {children && <div className="cr-note-p">{children}</div>}
      {footer && <div className="cr-note-f">{footer}</div>}
    </div>
  );
}
