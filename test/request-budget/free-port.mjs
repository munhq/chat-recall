// A free port for a server that another process starts a moment later.
// `listen(0)` gives a port of the range that the kernel also uses for each outgoing connection (32768 to 60999 on Linux).
// Between the close here and the start of the server, a connection or a parallel part of the check can take the port, and
// the server ends with EADDRINUSE. The ports of this range are given only to a program that asks for one by its number.
import { randomInt } from 'node:crypto';
import { createServer } from 'node:net';

export const FIRST_PORT = 20_000;
export const LAST_PORT = 31_999;
const TRIES = 100;

/** True when a server can listen on the port. */
function isFree(port) {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', (e) => (e.code === 'EADDRINUSE' ? done(false) : fail(e)));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

export async function freePort(pick = () => randomInt(FIRST_PORT, LAST_PORT + 1)) {
  for (let i = 0; i < TRIES; i++) {
    const port = pick();
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port in ${FIRST_PORT} to ${LAST_PORT} after ${TRIES} tries`);
}
