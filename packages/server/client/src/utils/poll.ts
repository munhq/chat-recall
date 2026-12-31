/**
 * Read again every `ms` while the page is visible. The next wait starts when the
 * read ends, so a slow read is never open twice. Returns the function that stops it.
 */
export function pollWhileVisible(read: () => Promise<unknown>, ms: number): () => void {
  let timer = 0;
  let stopped = false;
  const wait = () => { timer = window.setTimeout(run, ms); };
  const run = () => {
    const turn = document.visibilityState === 'visible' ? read() : Promise.resolve();
    void turn.finally(() => { if (!stopped) wait(); });
  };
  wait();
  return () => { stopped = true; window.clearTimeout(timer); };
}
