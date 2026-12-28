/** Archives in tests. */
import { gunzipSync } from 'node:zlib';
import type { RawContainer } from '../transcript/raw.js';

/** A whole archive, for an assertion. */
export function gunzipContainer(gz: Uint8Array): RawContainer {
  return JSON.parse(gunzipSync(gz).toString('utf-8')) as RawContainer;
}
