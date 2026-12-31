/** The layout of a multiplexer server, read from its own output and written as KDL. */
import { describe, expect, test } from 'vitest';
import { kdl, parseTmuxPanes, parseZellijPanes, percents, zellijLayout, type LayoutPane, type LayoutTab } from './pane-layout.js';

const row = (id: number, x: number, y: number, w: number, h: number, over: object = {}) => ({
  id, is_plugin: false, is_suppressed: false, is_floating: false, is_focused: false, title: `t${id}`,
  pane_x: x, pane_y: y, pane_columns: w, pane_rows: h, plugin_url: null, pane_cwd: '/missing', tab_position: 0, tab_name: 'main', ...over,
});
const pane = (id: string, x: number, y: number, w: number, h: number, over: Partial<LayoutPane> = {}): LayoutPane => ({ id, x, y, w, h, ...over });
const agent = (id: string) => (p: LayoutPane) => (p.id === id ? { command: ['/bin/sh', '-c', 'run "x"'], cwd: '/work' } : null);

describe('Zellij', () => {
  test('tabs in order, bars as plugins, and no hidden pane', () => {
    const tabs = parseZellijPanes(JSON.stringify([
      row(3, 0, 1, 80, 20, { tab_position: 1, tab_name: 'second' }),
      row(0, 0, 0, 80, 1, { is_plugin: true, plugin_url: 'zellij:tab-bar' }),
      row(1, 0, 1, 80, 20, { is_focused: true }),
      row(2, 0, 1, 80, 20, { is_suppressed: true }),
      row(9, 5, 5, 20, 5, { is_plugin: true, is_floating: true, plugin_url: 'zellij:session-manager' }),
    ]));
    expect(tabs.map((t) => [t.name, t.panes.map((p) => p.plugin ?? p.id)])).toEqual([['main', ['zellij:tab-bar', '1']], ['second', ['3']]]);
    expect(tabs[0].panes[1].focused).toBe(true);
  });

  test('a column beside two rows keeps its shape and its sizes', () => {
    const tab: LayoutTab = { name: 'main', panes: [
      pane('', 0, 0, 100, 1, { plugin: 'zellij:tab-bar' }),
      pane('1', 0, 1, 60, 40), pane('2', 60, 1, 40, 10), pane('3', 60, 11, 40, 30, { focused: true, title: 'api' }),
    ] };
    expect(zellijLayout([tab], agent('3'))).toBe(`layout {
    tab name="main" focus=true {
        pane size=1 borderless=true {
            plugin location="zellij:tab-bar"
        }
        pane split_direction="vertical" {
            pane size="60%"
            pane size="40%" split_direction="horizontal" {
                pane size="25%"
                pane size="75%" focus=true cwd="/work" command="/bin/sh" name="api" {
                    args "-c" "run \\"x\\""
                }
            }
        }
    }
    new_tab_template {
        pane size=1 borderless=true {
            plugin location="zellij:tab-bar"
        }
        pane
    }
}
`);
  });

  test('a stack opens the pane that was open', () => {
    const out = zellijLayout([{ panes: [pane('1', 0, 0, 80, 1), pane('2', 0, 1, 80, 30), pane('3', 0, 31, 80, 1)] }], () => null);
    expect(out.split('\n').map((l) => l.trim()).slice(2, 6)).toEqual(['pane stacked=true {', 'pane', 'pane expanded=true', 'pane']);
  });

  test('a floating pane keeps its place', () => {
    const out = zellijLayout([{ panes: [pane('1', 0, 0, 80, 30), pane('2', 10, 5, 40, 12, { floating: true })] }], agent('2'));
    expect(out).toContain('floating_panes {');
    expect(out).toContain('pane x=10 y=5 width=40 height=12 cwd="/work"');
  });

  test('text of a pane cannot end its string', () => {
    expect(kdl('a "b" \\ \n\u0007')).toBe('"a \\"b\\" \\\\ \\n"');
  });

  test('percents add up to 100', () => {
    for (const sizes of [[1, 1, 1], [1, 300], [7], [33, 33, 34, 50]]) {
      expect(percents(sizes).reduce((a, b) => a + b, 0)).toBe(100);
    }
  });
});

test('tmux: sessions, windows, and only a window name of the user', () => {
  const line = (...f: Array<string | number>) => f.join('<|>');
  const got = parseTmuxPanes([
    line('work', 0, 1, 0, 'abcd,80x24,0,0{40x24,0,0,1,39x24,41,0,2}', '%1', 0, 0, 0, 40, 24, '/a', 'api'),
    line('work', 0, 1, 0, 'abcd,80x24,0,0{40x24,0,0,1,39x24,41,0,2}', '%2', 1, 41, 0, 39, 24, '/b', 'api'),
    line('other', 3, 1, 1, 'ef,80x24,0,0,3', '%3', 1, 0, 0, 80, 24, '/c', 'zsh'), '',
  ].join('\n'));
  expect(got.map((s) => [s.name, s.tabs.map((t) => [t.name, t.active, t.panes.map((p) => [p.id, p.cwd, !!p.focused])])])).toEqual([
    ['work', [['api', true, [['%1', '/a', false], ['%2', '/b', true]]]]],
    ['other', [[undefined, true, [['%3', '/c', true]]]]],
  ]);
});
