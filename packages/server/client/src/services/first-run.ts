/**
 * First-run checklist: the four steps a new account takes, with live state.
 *
 * The derivation is a pure function so it is testable without a browser, and
 * so the checklist and the standalone e2e check (e2e/first-run.spec.ts) agree
 * on the rules: an item is done when the account has the data the item is
 * about, and the whole checklist leaves the page when the LAST item — the
 * first search — is done. The search item is the gate on purpose: a machine
 * and a sync are setup, the first search is the moment the product paid off.
 *
 * Commands are the CLI commands that close each item. They must exist; the
 * site's check-parity gate compares these names with the CLI.
 */

export type FirstRunItemState = 'done' | 'open';

export interface FirstRunInput {
  /** Device names (or ids) that can still sync. Revoked tokens are not here. */
  devices: string[];
  /** Sessions synced by those devices. */
  sessions: number;
  /** AI tools that reported at least one synced session. */
  tools: string[];
  /** The first search that found something, in ms. Null until it happens. */
  firstRecallAt: number | null;
  /** The account's own project names, for the example queries. */
  projects: string[];
}

export interface FirstRunItem {
  key: 'machine' | 'sessions' | 'tools' | 'search';
  title: string;
  state: FirstRunItemState;
  /** What the account has right now, in the row's value column. */
  value: string;
  /** The command that closes the item; null when the row holds the control. */
  command: string | null;
}

function done(b: boolean): FirstRunItemState {
  return b ? 'done' : 'open';
}

export function deriveFirstRun(input: FirstRunInput): FirstRunItem[] {
  const devices = input.devices.filter(Boolean);
  const tools = Array.from(new Set(input.tools.filter(Boolean)));
  return [
    {
      key: 'machine',
      title: 'Machine connected',
      state: done(devices.length > 0),
      value: devices.length > 0 ? devices.join(', ') : 'no device yet',
      command: 'npx chat-recall init',
    },
    {
      key: 'sessions',
      title: 'Sessions synced',
      state: done(input.sessions > 0),
      value: input.sessions > 0 ? `${input.sessions} synced` : 'no sessions yet',
      command: 'chat-recall sync',
    },
    {
      key: 'tools',
      title: 'AI tools connected',
      state: done(tools.length > 0),
      value: tools.length > 0 ? tools.join(', ') : 'no AI tool yet',
      command: 'chat-recall init',
    },
    {
      key: 'search',
      title: 'First search',
      state: done(input.firstRecallAt !== null),
      value: input.firstRecallAt !== null ? 'first recall found' : 'no search yet',
      command: null,
    },
  ];
}

/** The plate is gone once every item is done. */
export function firstRunDone(items: FirstRunItem[]): boolean {
  return items.length > 0 && items.every((i) => i.state === 'done');
}

/**
 * Three example queries built from the account's own project names, so the
 * last step is concrete: the first search is about work the account already
 * has, not a generic tour. One project is enough for all three; the questions
 * differ in what they ask, not in which project they ask it about.
 */
export function firstRunSearchExamples(projects: string[]): string[] {
  const project = projects.filter(Boolean)[0] || 'this project';
  return [
    `What did we decide in ${project}?`,
    `Which session changed ${project}?`,
    `Did I paste a key in ${project}?`,
  ];
}
