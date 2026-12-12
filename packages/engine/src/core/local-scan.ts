/**
 * `chat-recall scan`: find the credentials in the AI-tool transcripts of this machine.
 *
 * It reads the transcript files of every tool that `discoverHomes` finds, runs the builtin rules
 * of `scanTextForFindings` over their bytes, and groups the findings by key. It needs no account,
 * and nothing leaves the machine. With `verifyLive`, the managed trufflehog asks the issuer of each
 * candidate key whether the key still works; that call goes to the issuer only.
 *
 * A result holds the masked preview of each key (its last 4 characters), never the key.
 */
import { closeSync, openSync, readSync, statSync } from 'fs';
import { discoverHomes, transcriptFilesInHome, type HomeTool } from './home-discovery.js';
import { scanTextForFindings } from './secret-redactor.js';
import { dropFuzzyFindings } from './secret-precision.js';
import { classifySecret, secretSeverityRank, type SecretSeverity } from './secret-classify.js';
import { verifyLiveInFiles } from './secret-scanner.js';
import { resolveDetector } from './detector-install.js';

/** Bytes read at a time. A key that crosses a boundary is in the overlap of the next read. */
const CHUNK_BYTES = 16 * 1024 * 1024;
const OVERLAP_BYTES = 8 * 1024;

export interface LocalScanFile { path: string; tool: HomeTool; bytes: number; mtimeMs: number }

export interface LocalScanKey {
  rule: string;
  label: string;
  severity: SecretSeverity;
  rotateUrl?: string;
  /** The last 4 characters of the key, the rest as `*`. */
  preview: string;
  /** The transcripts that hold the key. */
  files: string[];
  tools: HomeTool[];
  /** The newest change of a transcript that holds the key. */
  lastSeenMs: number;
  /** True when the issuer accepted the key; undefined when nobody asked. */
  live?: boolean;
}

export interface LocalScanResult {
  homes: Array<{ tool: HomeTool; path: string; files: number }>;
  filesScanned: number;
  bytesScanned: number;
  /** Most severe first, the live keys first within one severity. */
  keys: LocalScanKey[];
  /** Set only with `verifyLive`: the number of distinct keys that their issuer accepted. */
  liveKeys?: number;
}

export interface LocalScanOptions {
  /** Only the homes of these tools. Default: every home that `discoverHomes` finds. */
  tools?: HomeTool[];
  /** Ask the issuers which keys still work (trufflehog). Needs `chat-recall detectors install trufflehog`. */
  verifyLive?: boolean;
  /** Called after each file, for a progress line. */
  onFile?: (done: number, total: number) => void;
  /** The options of `discoverHomes`; a test gives its own home folder. */
  discover?: Parameters<typeof discoverHomes>[0];
}

/** The transcript files of the homes on this machine. */
export function localTranscriptFiles(tools?: HomeTool[], discover?: Parameters<typeof discoverHomes>[0]): { homes: LocalScanResult['homes']; files: LocalScanFile[] } {
  const homes: LocalScanResult['homes'] = [];
  const files: LocalScanFile[] = [];
  const seen = new Set<string>();
  for (const h of discoverHomes(discover)) {
    if (tools && !tools.includes(h.tool)) continue;
    let n = 0;
    for (const path of transcriptFilesInHome(h.path, h.tool)) {
      if (seen.has(path)) continue;
      seen.add(path);
      let st;
      try { st = statSync(path); } catch { continue; }
      files.push({ path, tool: h.tool, bytes: st.size, mtimeMs: st.mtimeMs });
      n++;
    }
    homes.push({ tool: h.tool, path: h.path, files: n });
  }
  return { homes, files };
}

/**
 * The findings of one file, as rule and masked preview. The bytes are read as latin1, so a
 * SQLite page and a JSONL line give the same ASCII text, and a cut multi-byte character in a
 * chunk does not move the offsets of the next.
 */
export function scanFileForKeys(path: string, chunkBytes = CHUNK_BYTES): Array<{ rule: string; preview: string }> {
  const found = new Map<string, { rule: string; preview: string }>();
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(chunkBytes + OVERLAP_BYTES);
    let carry = 0;
    for (;;) {
      const n = readSync(fd, buf, carry, chunkBytes, null);
      if (n <= 0) break;
      const len = carry + n;
      const text = buf.toString('latin1', 0, len);
      for (const f of scanTextForFindings(text)) found.set(`${f.rule}\u0000${f.preview}`, { rule: f.rule, preview: f.preview });
      // The tail of this read starts the next one, so a key across the boundary is read whole.
      const keep = Math.min(OVERLAP_BYTES, len);
      buf.copy(buf, 0, len - keep, len);
      carry = keep;
    }
  } finally {
    closeSync(fd);
  }
  return dropFuzzyFindings([...found.values()], (f) => ({ detector: 'builtin', rule: f.rule }));
}

export async function scanLocalTranscripts(opts: LocalScanOptions = {}): Promise<LocalScanResult> {
  const { homes, files } = localTranscriptFiles(opts.tools, opts.discover);
  const keys = new Map<string, LocalScanKey>();
  let bytes = 0;
  files.forEach((file, i) => {
    let found: Array<{ rule: string; preview: string }> = [];
    try { found = scanFileForKeys(file.path); } catch { /* unreadable: the tool holds a lock or removed it */ }
    bytes += file.bytes;
    for (const f of found) {
      const type = classifySecret('builtin', f.rule);
      if (type.severity === 'noise') continue;
      const id = `${f.rule}\u0000${f.preview}`;
      const k = keys.get(id) ?? {
        rule: f.rule, label: type.label, severity: type.severity, rotateUrl: type.rotateUrl,
        preview: f.preview, files: [], tools: [], lastSeenMs: 0,
      };
      k.files.push(file.path);
      if (!k.tools.includes(file.tool)) k.tools.push(file.tool);
      k.lastSeenMs = Math.max(k.lastSeenMs, file.mtimeMs);
      keys.set(id, k);
    }
    opts.onFile?.(i + 1, files.length);
  });

  const result: LocalScanResult = { homes, filesScanned: files.length, bytesScanned: bytes, keys: [...keys.values()] };
  if (opts.verifyLive) {
    const r = resolveDetector('trufflehog');
    if (!('path' in r)) {
      throw new Error(`trufflehog is not ready (${r.error}). Run \`chat-recall detectors install trufflehog\`, then scan again.`);
    }
    const candidates = [...new Set(result.keys.flatMap((k) => k.files))];
    const live = verifyLiveInFiles(r.path, candidates);
    result.liveKeys = new Set(live.map((l) => l.keyHash)).size;
    for (const k of result.keys) k.live = false;
    for (const l of live) {
      const match = result.keys.find((k) => k.preview === l.preview && k.files.includes(l.file));
      if (match) { match.live = true; continue; }
      // A key that trufflehog knows and the builtin rules do not: its own row.
      const type = classifySecret('trufflehog', l.rule);
      const id = `${l.rule}\u0000${l.preview}`;
      const k = result.keys.find((x) => `${x.rule}\u0000${x.preview}` === id) ?? (() => {
        const row: LocalScanKey = {
          rule: l.rule, label: type.label, severity: type.severity === 'noise' ? 'high' : type.severity,
          rotateUrl: type.rotateUrl, preview: l.preview, files: [], tools: [], lastSeenMs: 0, live: true,
        };
        result.keys.push(row);
        return row;
      })();
      k.live = true;
      if (!k.files.includes(l.file)) {
        k.files.push(l.file);
        const f = files.find((x) => x.path === l.file);
        if (f) {
          if (!k.tools.includes(f.tool)) k.tools.push(f.tool);
          k.lastSeenMs = Math.max(k.lastSeenMs, f.mtimeMs);
        }
      }
    }
  }
  result.keys.sort((a, b) =>
    secretSeverityRank(a.severity) - secretSeverityRank(b.severity)
    || Number(b.live === true) - Number(a.live === true)
    || b.files.length - a.files.length
    || b.lastSeenMs - a.lastSeenMs);
  return result;
}
