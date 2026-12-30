/** Sends one request again while the server answers 429 (it did not process the request). */
const RETRY_DELAYS_MS = [2000, 8000, 30_000];
/** The longest wait that one Retry-After header can ask for. */
const MAX_WAIT_MS = 60_000;

export type Wait = (ms: number) => Promise<void>;
const sleep: Wait = (ms) => new Promise<void>((done) => { setTimeout(done, ms); });

export async function fetchWhenAdmitted(send: () => Promise<Response>, wait: Wait = sleep): Promise<Response> {
  for (const delay of RETRY_DELAYS_MS) {
    const res = await send();
    if (res.status !== 429) return res;
    const asked = Number(res.headers.get('retry-after')) * 1000;
    await res.body?.cancel();
    await wait(asked > 0 ? Math.min(asked, MAX_WAIT_MS) : delay);
  }
  return send();
}
