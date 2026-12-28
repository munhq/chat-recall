/** Unzip gzipped bytes as a stream of text, so the size of the text does not set the memory. */
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export type GzipBytes = AsyncIterable<Uint8Array> | Uint8Array;

/** The unzipped text of gzipped bytes, piece by piece. */
export async function* gunzipPieces(gz: GzipBytes): AsyncGenerator<string> {
  const source = Readable.from(gz instanceof Uint8Array ? [gz] : gz, { objectMode: false });
  const gunzip = createGunzip({ chunkSize: 256 * 1024 });
  // An error of the source ends the unzip with that error.
  source.on('error', (e) => gunzip.destroy(e));
  source.pipe(gunzip);
  const decoder = new StringDecoder('utf8');
  try {
    for await (const chunk of gunzip) yield decoder.write(chunk as Buffer);
    const rest = decoder.end();
    if (rest) yield rest;
  } finally {
    source.destroy();
    gunzip.destroy();
  }
}

/** Whether the bytes were not valid gzip, and not a failed read. */
export function isZlibError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('Z_');
}
