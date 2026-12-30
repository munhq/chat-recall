/** The part of the protobuf wire format that the Antigravity reader needs. */
export type WireValue = number | Uint8Array;

function varint(b: Uint8Array, at: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (let i = at; i < b.length && i < at + 10; i++) {
    value += (b[i] & 0x7f) * scale;
    if (b[i] < 0x80) return [value, i + 1];
    scale *= 128;
  }
  throw new Error('bad varint');
}

/** The first value of a field, by a path of field numbers. */
export function field(b: Uint8Array, ...path: number[]): WireValue | undefined {
  let cur: WireValue | undefined = b;
  for (const want of path) {
    if (!(cur instanceof Uint8Array)) return undefined;
    const buf: Uint8Array = cur;
    cur = undefined;
    for (let i = 0; i < buf.length;) {
      let tag: number;
      let value: WireValue | undefined;
      [tag, i] = varint(buf, i);
      const wire = tag % 8;
      if (wire === 0) [value, i] = varint(buf, i);
      else if (wire === 2) {
        let n: number;
        [n, i] = varint(buf, i);
        if (i + n > buf.length) throw new Error('bad length');
        value = buf.subarray(i, i + n);
        i += n;
      } else if (wire === 1) i += 8;
      else if (wire === 5) i += 4;
      else throw new Error('bad wire type');
      if (Math.floor(tag / 8) === want && value !== undefined) { cur = value; break; }
    }
  }
  return cur;
}

/** A repeated integer field in its packed form, or its one value. */
export function packedInts(v: WireValue | undefined): number[] {
  if (v === undefined) return [];
  if (typeof v === 'number') return [v];
  const out: number[] = [];
  for (let i = 0; i < v.length;) {
    let n: number;
    [n, i] = varint(v, i);
    out.push(n);
  }
  return out;
}

export function utf8(v: WireValue | undefined): string {
  return v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '';
}
