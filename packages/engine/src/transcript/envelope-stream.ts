/**
 * The messages of a stored body (an envelope, its base or one segment), one at a time
 * from pieces of its JSON text. Its memory is one message, for a body of any size.
 */

/** Characters that one message can have. A longer one is left out. */
const MESSAGE_MAX_CHARS = 16 * 1024 * 1024;

export async function* envelopeMessages(pieces: AsyncIterable<string>): AsyncGenerator<{ content?: unknown }> {
  let depth = 0;
  let inString = false;
  let escaped = false;
  /** The text of the string that is open at depth 1, which can be a key. */
  let key = '';
  let inMessages = false;
  let held: string[] = [];
  let heldChars = 0;
  for await (const s of pieces) {
    let from = 0;
    let keyFrom = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) {
          inString = false;
          if (depth === 1) key += s.slice(keyFrom, i);
        }
        continue;
      }
      if (c === 34) {
        inString = true;
        if (depth === 1) { key = ''; keyFrom = i + 1; }
      } else if (c === 58) {
        if (depth === 1) inMessages = key === 'messages';
      } else if (c === 123 || c === 91) {
        if (depth === 2 && inMessages) { from = i; held = []; heldChars = 0; }
        depth++;
      } else if (c === 125 || c === 93) {
        depth--;
        if (depth === 2 && inMessages && heldChars <= MESSAGE_MAX_CHARS) {
          held.push(s.slice(from, i + 1));
          const text = held.join('');
          held = [];
          let message: unknown;
          try { message = JSON.parse(text); } catch { message = null; }
          if (message && typeof message === 'object') yield message;
        }
      }
    }
    if (depth === 1 && inString) key = key.length < 256 ? key + s.slice(keyFrom) : key;
    if (depth >= 3 && inMessages) {
      heldChars += s.length - from;
      if (heldChars <= MESSAGE_MAX_CHARS) held.push(s.slice(from)); else held = [];
    }
  }
}
