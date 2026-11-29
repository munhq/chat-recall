import { describe, test, expect } from 'vitest';
import { renderSystemdUnit, renderLaunchdPlist, renderWindowsTaskCommand, WATCH_HEAP_MB, WATCH_SEMI_SPACE_MB } from './service-installer.js';

describe('service-installer renders', () => {
  const node = '/usr/local/bin/node';
  const watchJs = '/Users/alice/.nvm/.../chat-recall/dist/watch.js';
  const logFile = '/Users/alice/.chat-recall/watch.log';

  test('systemd unit fixes the glibc thresholds, so large buffers return to the system at the free', () => {
    const unit = renderSystemdUnit(watchJs, node, logFile);
    expect(unit).toContain('Environment=MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072');
    // The [Service] section carries it: systemd ignores Environment under [Unit].
    expect(unit.indexOf('[Service]')).toBeLessThan(unit.indexOf('Environment=MALLOC_'));
  });

  test('systemd unit interpolates ExecStart + log paths (no literal ${...})', () => {
    const unit = renderSystemdUnit(watchJs, node, logFile);
    // --expose-gc lets the daemon return the pages of a finished unit of work
    // (issue #16). The heap bound alone does not bound the cgroup peak.
    expect(unit).toContain(`ExecStart=${node} --max-old-space-size=${WATCH_HEAP_MB} --max-semi-space-size=${WATCH_SEMI_SPACE_MB} --expose-gc ${watchJs}`);
    // JOURNAL, not append:. A file redirected by systemd cannot be rotated by
    // anyone — systemd holds the fd, so the daemon renaming or truncating it
    // leaves systemd writing into a hole. It reached 45 MB on the maintainer's
    // machine with nothing able to trim it. journald rotates and applies disk
    // limits already; read it with `journalctl --user -u chat-recall-watch`.
    expect(unit).toContain('StandardOutput=journal');
    expect(unit).toContain('StandardError=journal');
    expect(unit).not.toContain('append:');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('WantedBy=default.target');
    // The bug we fixed: no un-interpolated template vars should leak.
    expect(unit).not.toContain('${');
  });

  test('launchd plist is valid XML and interpolates ProgramArguments', () => {
    const plist = renderLaunchdPlist(watchJs, node, logFile);
    expect(plist).toContain('<plist version="1.0"><dict>');
    expect(plist).toContain('</dict></plist>');
    expect(plist).toContain('<key>Label</key><string>com.chat-recall.watch</string>');
    // ProgramArguments MUST contain the real paths, not literal ${node}.
    expect(plist).toContain(`<string>${node}</string>`);
    expect(plist).toContain(`<string>${watchJs}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain('<key>KeepAlive</key><true/>');
    expect(plist).toContain(`<key>StandardOutPath</key><string>${logFile}</string>`);
    // No un-interpolated vars.
    expect(plist).not.toContain('${');
  });

  test('windows schtasks command quotes paths with spaces', () => {
    const cmd = renderWindowsTaskCommand(watchJs, node);
    expect(cmd).toContain('schtasks /create');
    expect(cmd).toContain('/sc onlogon');
    expect(cmd).toContain('/rl LIMITED');
    // Both paths are escaped-quoted inside the /tr argument.
    expect(cmd).toContain(`\\"${node}\\"`);
    expect(cmd).toContain(`\\"${watchJs}\\"`);
  });

  test('launchd plist handles a custom label', () => {
    const plist = renderLaunchdPlist(watchJs, node, logFile, 'com.example.foo');
    expect(plist).toContain('<string>com.example.foo</string>');
  });
});

describe('the Windows Scheduled Task command', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const WATCH = 'C:\\Users\\First Last\\AppData\\Roaming\\npm\\node_modules\\chat-recall\\dist\\watch.js';
  const LOG = 'C:\\Users\\First Last\\.chat-recall\\watch.log';

  test('redirects stdout and stderr to the log the CLI advertises', () => {
    // systemd gets StandardOutput=append: and launchd gets StandardOutPath;
    // the Scheduled Task had NO redirection, so every diagnostic was discarded
    // while the CLI told the user to read a file that was never created. A
    // crash-looping collector with no log cannot be diagnosed at all.
    const cmd = renderWindowsTaskCommand(WATCH, NODE, 'chat-recall-watch', LOG);
    expect(cmd).toContain('>>');
    expect(cmd).toContain('2>&1');
    expect(cmd).toContain(LOG);
  });

  test('paths with spaces stay quoted — Program Files and First Last', () => {
    // Both of these are the DEFAULT on Windows, not edge cases.
    const cmd = renderWindowsTaskCommand(WATCH, NODE, 'chat-recall-watch', LOG);
    expect(cmd).toContain(`\\"${NODE}\\"`);
    expect(cmd).toContain(`\\"${WATCH}\\"`);
    expect(cmd).toContain(`\\"${LOG}\\"`);
  });

  test('the heap cap survives the wrapper', () => {
    const cmd = renderWindowsTaskCommand(WATCH, NODE, 'chat-recall-watch', LOG);
    expect(cmd).toContain(`--max-old-space-size=${WATCH_HEAP_MB}`);
  });

  test('without a log file it stays a bare invocation, not a broken redirect', () => {
    const cmd = renderWindowsTaskCommand(WATCH, NODE);
    expect(cmd).not.toContain('>>');
    expect(cmd).toContain(`--max-old-space-size=${WATCH_HEAP_MB}`);
  });

  test('every platform starts the daemon with the SAME measured heap bound', () => {
    // The collector peaked at 1.64 GiB inside a 2 GiB cgroup because V8 expanded
    // old space to its 1536 MiB ceiling on a bursty walk, while the live heap
    // after collection was 10-65 MiB. The ceiling has to stay low enough that a
    // walk cannot reach systemd's MemoryHigh, and high enough for the largest
    // single session the FULL_BUILD_MAX_BYTES ceiling still lets through (~300
    // MiB working set).
    expect(WATCH_HEAP_MB).toBeGreaterThanOrEqual(384);
    expect(WATCH_HEAP_MB).toBeLessThanOrEqual(768);
    const unit = renderSystemdUnit(WATCH, NODE, LOG);
    const plist = renderLaunchdPlist(WATCH, NODE, LOG);
    const task = renderWindowsTaskCommand(WATCH, NODE, 'chat-recall-watch', LOG);
    for (const rendered of [unit, plist, task]) {
      expect(rendered).toContain(`--max-old-space-size=${WATCH_HEAP_MB}`);
      expect(rendered).toContain(`--max-semi-space-size=${WATCH_SEMI_SPACE_MB}`);
      expect(rendered).not.toContain('--max-old-space-size=1536');
    }
  });
});

/**
 * systemd reads the start limiter from [Unit] and ignores it under [Service],
 * without complaining. It shipped in the wrong section once: the unit said
 * StartLimitIntervalSec=0 and `systemctl show` reported the 10s default, so the
 * collector could still be abandoned after a crash loop — the failure the
 * setting exists to prevent, with a line in the file claiming otherwise.
 */
describe('unit sections', () => {
  const unit = renderSystemdUnit('/x/watch.js', '/x/node', '/x/watch.log');
  const inUnit = unit.slice(unit.indexOf('[Unit]'), unit.indexOf('[Service]'));
  const inService = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'));

  test('the start limiter is in [Unit], where systemd reads it', () => {
    expect(inUnit).toContain('StartLimitIntervalSec=0');
    expect(inService).not.toContain('StartLimitIntervalSec');
  });

  test('the memory caps are in [Service], where systemd reads those', () => {
    expect(inService).toContain('MemoryMax=2G');
    expect(inService).toContain('MemoryHigh=1G');
    // A daemon throttled above MemoryHigh cannot end itself, so systemd restarts one that stops pinging.
    expect(inService).toContain('WatchdogSec=300');
    expect(inService).toContain('NotifyAccess=all');
    expect(inUnit).not.toContain('Memory');
  });

  test('oomd is told to pick another cgroup first', () => {
    expect(inService).toContain('ManagedOOMPreference=avoid');
  });
});
