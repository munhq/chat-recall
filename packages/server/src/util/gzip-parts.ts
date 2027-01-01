/**
 * One gzip stream from parts of text that are compressed at the same time.
 *
 * zlib compresses a stream on one thread: an export of 10,000 sessions used 80 ms for it
 * (issue #123). Each part here is a run of deflate blocks that ends on a byte, so the parts
 * follow each other in one gzip member (RFC 1952), and every client reads it.
 */
import { promisify } from 'node:util';
import { constants, crc32, deflateRaw } from 'node:zlib';

const deflate = promisify<Buffer, { level: number; chunkSize: number; finishFlush: number }, Buffer>(deflateRaw);

/** The threads that Node.js has for zlib. */
const AT_ONCE = 4;
const CHUNK_BYTES = 256 * 1024;
/** Magic number, deflate, no flags, no time, fastest level, unknown system. */
const HEADER = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 4, 255]);
/** The last block of the stream: it is empty. */
const LAST_BLOCK = Buffer.from([3, 0]);

export async function* gzipParts(parts: AsyncIterable<string>): AsyncGenerator<Buffer> {
  yield HEADER;
  /** The parts in work: part `n` is at the place `n % AT_ONCE`. */
  const open: Array<Promise<Buffer>> = [];
  let count = 0;
  let check = 0;
  let size = 0;
  for await (const part of parts) {
    const bytes = Buffer.from(part);
    if (bytes.length === 0) continue;
    if (count >= AT_ONCE) yield await open[count % AT_ONCE];
    check = crc32(bytes, check);
    size += bytes.length;
    const done = deflate(bytes, { level: 1, chunkSize: CHUNK_BYTES, finishFlush: constants.Z_SYNC_FLUSH });
    // The loop below awaits it and gives its error. An error before that is not unhandled.
    done.catch(() => undefined);
    open[count % AT_ONCE] = done;
    count += 1;
  }
  for (let n = Math.max(0, count - AT_ONCE); n < count; n += 1) yield await open[n % AT_ONCE];
  const end = Buffer.alloc(8);
  end.writeUInt32LE(check, 0);
  end.writeUInt32LE(size % 2 ** 32, 4);
  yield Buffer.concat([LAST_BLOCK, end]);
}
