// Replacing URLs and paths in one database value, serialized or not.

import { parseSerialized, stringToken, MAX_DEPTH } from './serialized.js';

// Only ASCII letters and digits continue a name. An Arabic comma, a full stop like 。 or an Arabic letter
// right after an address ends it, because addresses themselves are written in ASCII.
const isAlnum = (c) => c !== undefined && (
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
);
const isNameByte = (c) => isAlnum(c) || c === 0x2d || c === 0x5f; // - _

const jsonSlashes = (s) => s.replace(/\//g, '\\/');
const lowerHex = (s) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
const hostPrefix = (u) => /^(?:https?:)?\/\/[^/]*/i.exec(u)[0];

/** Replacement pairs for a URL change: both schemes, protocol-relative, JSON-escaped and URL-encoded. */
export function urlPairs(fromUrl, toUrl) {
  const parse = (value, label) => {
    let u;
    try {
      u = new URL(value);
    } catch {
      throw new Error(`${label} is not a valid URL`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${label} must start with http:// or https://`);
    if (u.username || u.password) throw new Error(`${label} must not contain a user name or password`);
    return value.replace(/\/+$/, '');
  };
  const from = parse(fromUrl, 'The source URL');
  const to = parse(toUrl, 'The destination URL');
  if (from === to) return [];
  const bare = (u) => u.replace(/^https?:/i, '');
  const fromBare = bare(from);
  const toBare = bare(to);
  const toScheme = to.slice(0, to.length - toBare.length);
  const forms = [];
  for (const scheme of ['http:', 'https:']) {
    if (scheme + fromBare !== to) forms.push([scheme + fromBare, toScheme + toBare]);
  }
  if (fromBare !== toBare) forms.push([fromBare, toBare]);
  const out = [];
  // `fold` is how many leading bytes (scheme and host) match without regard to letter case.
  for (const [a, b] of forms) {
    const prefix = hostPrefix(a);
    const plain = (x) => x;
    for (const t of [plain, jsonSlashes, encodeURIComponent]) {
      out.push({ from: t(a), to: t(b), kind: 'url', fold: t(prefix).length });
    }
    const encoded = encodeURIComponent(a);
    if (lowerHex(encoded) !== encoded) {
      out.push({ from: lowerHex(encoded), to: lowerHex(encodeURIComponent(b)), kind: 'url', fold: encodeURIComponent(prefix).length });
    }
  }
  return out;
}

/** Replacement pairs for a folder change, in the slash styles a database may hold. */
export function pathPairs(fromPath, toPath) {
  const clean = (p, label) => {
    const v = String(p).replace(/[\\/]+$/, '');
    if (v.length < 4 || !/[\\/]/.test(v)) throw new Error(`${label} is too short to replace safely: ${p}`);
    return v;
  };
  const from = clean(fromPath, 'The source path');
  const to = clean(toPath, 'The destination path');
  const fwd = (p) => p.replace(/\\/g, '/');
  const out = [];
  // backslashes: how many make one separator after a match in this style (0 for forward slashes).
  // fold: how many leading bytes match without regard to letter case (a Windows drive letter).
  const drive = /^[A-Za-z]:/.test(from) ? 1 : 0;
  const add = (a, b, backslashes = 0) => {
    if (a !== b && !out.some((x) => x.from === a)) out.push({ from: a, to: b, kind: 'path', backslashes, fold: drive });
  };
  add(fwd(from), fwd(to));
  add(jsonSlashes(fwd(from)), jsonSlashes(fwd(to)));
  if (drive) {
    const back = fwd(from).replace(/\//g, '\\');
    add(back, fwd(to), 1);
    add(back.replace(/\\/g, '\\\\'), fwd(to), 2); // inside JSON
  }
  return out;
}

/** A pair the user typed: replaced exactly as written, wherever it occurs. */
export function literalPair(from, to) {
  if (!from) throw new Error('The text to search for must not be empty');
  return { from, to, kind: 'literal' };
}

/** Would this match be part of a longer name, like old.test inside old.test.example? */
function continuesName(buf, start, end, kind) {
  if (kind === 'literal') return false;
  const next = buf[end];
  if (isNameByte(next)) return true;
  if (next === 0x2e && isAlnum(buf[end + 1])) return true; // .au, .bak
  if (kind === 'url' && next === 0x3a && buf[end + 1] >= 0x30 && buf[end + 1] <= 0x39) return true; // another port
  if (kind === 'path') {
    const prev = buf[start - 1];
    if (isNameByte(prev) || prev === 0x2e) return true;
  }
  return false;
}

const WORD_CHAR = /^[\p{L}\p{N}\p{M}]$/u;

/** Where does a file name that starts at `at` end? Letters of any language belong to it, punctuation does not. */
function segmentEnd(buf, at) {
  let end = at;
  while (end < buf.length) {
    const c = buf[end];
    if (c < 0x80) {
      if (!(isNameByte(c) || c === 0x2e)) break;
      end++;
      continue;
    }
    const size = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 0;
    if (!size || end + size > buf.length || !WORD_CHAR.test(buf.toString('utf8', end, end + size))) break;
    end += size;
  }
  return end;
}
const isHex = (c) => c !== undefined && ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66));

/** After a single backslash: could this be an escape such as \n, \t, \u00e9 or \x41 rather than a folder? */
function looksLikeEscape(buf, at) {
  const c = buf[at];
  if ([0x6e, 0x72, 0x74, 0x66, 0x76, 0x62].includes(c)) return true; // n r t f v b
  if (c === 0x75) return buf[at + 1] === 0x7b || [1, 2, 3, 4].every((k) => isHex(buf[at + k])); // \u{...} or \uXXXX
  if (c === 0x78) return isHex(buf[at + 1]) && isHex(buf[at + 2]); // \xHH
  return false;
}

/**
 * After a Windows folder was replaced, turn what follows from \\uploads\\a.jpg into /uploads/a.jpg.
 * Stops at the first byte that is not clearly part of a file name.
 */
function readTail(buf, at, backslashes) {
  const parts = [];
  let i = at;
  let ambiguous = false;
  for (;;) {
    let n = 0;
    while (n < backslashes && buf[i + n] === 0x5c) n++;
    const end = segmentEnd(buf, i + n);
    if (n !== backslashes || end === i + n) break;
    // A literal \n after the folder is a line break, not a folder called n...: leave it as it is.
    if (backslashes === 1 && looksLikeEscape(buf, i + n)) {
      ambiguous = true;
      break;
    }
    parts.push(Buffer.from('/'), buf.subarray(i + n, end));
    i = end;
  }
  return { text: Buffer.concat(parts), end: i, ambiguous };
}

function lowerAscii(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i < out.length; i++) if (out[i] >= 0x41 && out[i] <= 0x5a) out[i] |= 0x20;
  return out;
}

const SERIALIZED_START = /^(?:N;|[bidrR]:[^;]{1,64};|[sSOCE]:\d+:"|a:\d+:\{)/;
const SURELY_SERIALIZED = /^(?:[sS]:\d+:"|[OCE]:\d+:"|a:\d+:\{)/;
const ESCAPED_STRING = /(?:^|[;{])S:\d+:"/; // PHP's escaped form, which PHP itself never writes
const EMBEDDED_SERIALIZED = /(?:^|[^A-Za-z0-9])[sS]:\d+:"/;
// The same inside a JSON string, where the quote is written \" (or \\\" one level deeper).
const JSON_SERIALIZED = /(?:^|[^A-Za-z0-9])[sS]:\d+:\\+"/;
const isSpace = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** Where each JSON string in valid JSON text starts and ends, without its quotes. */
function* jsonStrings(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0x22) continue;
    let j = i + 1;
    while (buf[j] !== 0x22) j += buf[j] === 0x5c ? 2 : 1;
    yield [i + 1, j];
    i = j;
  }
}

/** Write a string as the inside of a JSON string, with \/ and \u00e9 escapes or without them. */
function jsonEncode(text, style) {
  let out = JSON.stringify(text).slice(1, -1);
  if (style.slash) out = out.replace(/\//g, '\\/');
  if (style.unicode) out = out.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return out;
}

/** The escaping style that writes `raw` back byte for byte from its decoded text, or null if none does. */
function jsonStyle(text, raw, hint) {
  const styles = [hint, { slash: !hint.slash, unicode: hint.unicode }, { slash: hint.slash, unicode: !hint.unicode }, { slash: !hint.slash, unicode: !hint.unicode }];
  return styles.find((style) => jsonEncode(text, style) === raw) ?? null;
}

const isUtf8 = (buf) => Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);

export function createReplacer(pairs) {
  const list = pairs.map((p) => {
    const from = Buffer.from(p.from);
    const fold = p.fold ?? 0;
    return { kind: p.kind, backslashes: p.backslashes ?? 0, from, to: Buffer.from(p.to), fold, lower: fold ? lowerAscii(from) : null };
  });
  const folds = list.some((p) => p.fold);
  const stats = { replaced: 0, serialized: 0, longerName: 0, ambiguous: 0 };

  /** How many bytes of the text at `at` are written exactly like the pair, letter case included? */
  const alike = (p, buf, at) => {
    let n = 0;
    for (let k = 0; k < p.from.length; k++) if (p.from[k] === buf[at + k]) n++;
    return n;
  };

  /** Where does this pair occur at or after `at`? The first `fold` bytes may differ in letter case. */
  function find(p, buf, low, at) {
    if (!p.fold) return buf.indexOf(p.from, at);
    for (;;) {
      const i = low.indexOf(p.lower, at);
      if (i === -1) return -1;
      if (buf.compare(p.from, p.fold, p.from.length, i + p.fold, i + p.from.length) === 0) return i;
      at = i + 1;
    }
  }

  const contains = (buf) => {
    const low = folds ? lowerAscii(buf) : null;
    return list.some((p) => find(p, buf, low, 0) !== -1);
  };

  /** One pass, leftmost then longest, so that new text is never replaced a second time. */
  function plain(buf, issues) {
    const low = folds ? lowerAscii(buf) : null;
    const next = list.map((p) => find(p, buf, low, 0));
    const parts = [];
    let done = 0;
    let counted = 0; // end of the last match that was skipped, so each place is counted once
    for (;;) {
      let best = -1;
      for (let i = 0; i < list.length; i++) {
        if (next[i] !== -1 && next[i] < done) next[i] = find(list[i], buf, low, done);
        if (next[i] === -1) continue;
        if (best === -1 || next[i] < next[best]) best = i;
        else if (next[i] === next[best]) {
          // Longest wins. Of equal length, the one written most like the text (%3a or %3A) keeps its style.
          const longer = list[i].from.length - list[best].from.length;
          if (longer > 0 || (longer === 0 && alike(list[i], buf, next[i]) > alike(list[best], buf, next[best]))) best = i;
        }
      }
      if (best === -1) break;
      const at = next[best];
      const end = at + list[best].from.length;
      if (continuesName(buf, at, end, list[best].kind)) {
        if (end > counted) stats.longerName++;
        counted = end;
        next[best] = find(list[best], buf, low, at + 1);
        continue;
      }
      parts.push(buf.subarray(done, at), list[best].to);
      stats.replaced++;
      done = end;
      if (list[best].backslashes) {
        const tail = readTail(buf, end, list[best].backslashes);
        if (tail.ambiguous) {
          stats.ambiguous++;
          issues?.add('partial-windows-path');
        }
        parts.push(tail.text);
        done = tail.end;
      }
    }
    if (!parts.length) return buf;
    parts.push(buf.subarray(done));
    return Buffer.concat(parts);
  }

  /**
   * Rewrite one value. `issues` receives codes for text that was left as it was.
   * Returns the same buffer object when nothing changed.
   */
  function value(buf, issues, depth = 0) {
    if (!contains(buf)) return buf;
    let a = 0;
    let b = buf.length;
    while (a < b && isSpace(buf[a])) a++;
    while (b > a && isSpace(buf[b - 1])) b--;
    const body = buf.subarray(a, b);
    const head = body.toString('latin1', 0, 80);
    if (SERIALIZED_START.test(head)) {
      const tokens = depth < MAX_DEPTH ? parseSerialized(body) : null;
      if (tokens) return serialized(buf, a, b, body, tokens, issues, depth);
      if (SURELY_SERIALIZED.test(head)) {
        issues.add(ESCAPED_STRING.test(body.toString('latin1')) ? 'escaped-serialized' : 'broken-serialized');
        return buf;
      }
    }
    const text = buf.toString('latin1');
    // JSON whose strings hold serialized data: rewrite each string decoded, so the lengths count real bytes.
    if (JSON_SERIALIZED.test(text) && depth < MAX_DEPTH) {
      const done = json(buf, a, b, body, issues, depth);
      if (done) return done;
    }
    // Text that carries serialized pieces inside it: changing it would break their lengths.
    if (EMBEDDED_SERIALIZED.test(text) || JSON_SERIALIZED.test(text)) {
      issues.add('embedded-serialized');
      return buf;
    }
    return plain(buf, issues);
  }

  /**
   * A value that is JSON as a whole. Each string that holds the old value is decoded, rewritten
   * (serialized data in it gets new lengths) and written back in the same escaping style.
   * Returns null when the value is not JSON; then the caller leaves it as it was.
   */
  function json(buf, a, b, body, issues, depth) {
    if (!isUtf8(body)) return null;
    const source = body.toString('utf8');
    try {
      JSON.parse(source);
    } catch {
      return null;
    }
    const hint = { slash: source.includes('\\/'), unicode: !/[^\x00-\x7f]/.test(source) };
    const parts = [];
    let done = 0;
    for (const [start, end] of jsonStrings(body)) {
      const raw = body.toString('utf8', start, end);
      const text = JSON.parse(`"${raw}"`);
      const decoded = Buffer.from(text, 'utf8');
      if (!contains(decoded)) continue;
      const style = jsonStyle(text, raw, hint);
      if (!style) {
        issues.add('json-serialized');
        return buf;
      }
      const changed = value(decoded, issues, depth + 1);
      if (changed === decoded) continue;
      if (!isUtf8(changed)) {
        issues.add('json-serialized');
        return buf;
      }
      parts.push(body.subarray(done, start), Buffer.from(jsonEncode(changed.toString('utf8'), style), 'utf8'));
      done = end;
    }
    if (!parts.length) return buf;
    parts.push(body.subarray(done));
    return Buffer.concat([buf.subarray(0, a), ...parts, buf.subarray(b)]);
  }

  function serialized(buf, a, b, body, tokens, issues, depth) {
    const parts = [];
    let done = 0;
    for (const t of tokens) {
      const content = body.subarray(t.start, t.end);
      if (t.type === 'string') {
        const changed = value(content, issues, depth + 1);
        if (changed === content) continue;
        parts.push(body.subarray(done, t.tokenStart), stringToken(changed));
        done = t.tokenEnd;
      } else if (contains(content)) {
        issues.add(t.type === 'key' ? 'array-key' : 'custom-payload');
      }
    }
    if (!parts.length) return buf;
    stats.serialized++;
    parts.push(body.subarray(done));
    return Buffer.concat([buf.subarray(0, a), ...parts, buf.subarray(b)]);
  }

  return { value, contains, stats };
}

export const ISSUE_TEXT = {
  'broken-serialized': 'looks serialized but does not parse; left as it was',
  'escaped-serialized': 'has a serialized string in PHP\'s escaped S: form; left as it was',
  'embedded-serialized': 'has serialized data inside other text; left as it was',
  'json-serialized': 'has serialized data inside JSON written in a style this tool cannot write back exactly; left as it was',
  'partial-windows-path': 'a Windows path was only partly rewritten, because a backslash after it may be an escape such as \\n',
  'custom-payload': 'custom Serializable payload mentions the old value; left as it was',
  'array-key': 'an array key mentions the old value; keys are not rewritten',
  'outside-insert': 'old value found outside inserted rows; left as it was',
};
