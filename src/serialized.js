// A reader for the PHP serialize() format that works on bytes.
// It only locates the string tokens. It never builds objects and never runs anything,
// so data from a site cannot make anything happen on this computer.

export const MAX_DEPTH = 256;

const DIGIT = (c) => c >= 0x30 && c <= 0x39;
const QUOTE = 0x22;
const COLON = 0x3a;
const SEMI = 0x3b;
const OPEN = 0x7b;
const CLOSE = 0x7d;

class ParseError extends Error {}

function expect(buf, pos, byte) {
  if (buf[pos] !== byte) throw new ParseError(`expected ${String.fromCharCode(byte)} at ${pos}`);
  return pos + 1;
}

function readLength(buf, pos) {
  let end = pos;
  let n = 0;
  while (DIGIT(buf[end])) n = n * 10 + (buf[end++] - 0x30);
  if (end === pos || end - pos > 12) throw new ParseError(`bad length at ${pos}`);
  return [n, end];
}

function readUntilSemi(buf, pos, pattern) {
  const end = buf.indexOf(SEMI, pos);
  if (end === -1 || end - pos > 64 || !pattern.test(buf.toString('latin1', pos, end))) {
    throw new ParseError(`bad scalar at ${pos}`);
  }
  return end + 1;
}

/** `len:"bytes"` starting at pos. Returns the byte range of the content and the position after the quote. */
function readQuoted(buf, pos) {
  const [len, afterLen] = readLength(buf, pos);
  const start = expect(buf, expect(buf, afterLen, COLON), QUOTE);
  const end = start + len;
  if (end >= buf.length) throw new ParseError(`string longer than the data at ${pos}`);
  return { start, end, next: expect(buf, end, QUOTE) };
}

/** Walk one value, reporting string, key and custom tokens. Returns the position after the value. */
function walk(buf, pos, visit, depth, asKey) {
  if (depth > MAX_DEPTH) throw new ParseError('nested too deeply');
  const type = buf[pos];
  if (type === 0x4e) return expect(buf, pos + 1, SEMI); // N;
  let p = expect(buf, pos + 1, COLON);
  switch (type) {
    case 0x62: // b
      return readUntilSemi(buf, p, /^[01]$/);
    case 0x69: // i
      return readUntilSemi(buf, p, /^[+-]?\d+$/);
    case 0x64: // d
      return readUntilSemi(buf, p, /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|-?INF|NAN)$/);
    case 0x72: // r
    case 0x52: // R
      return readUntilSemi(buf, p, /^\d+$/);
    case 0x73: { // s
      const s = readQuoted(buf, p);
      const next = expect(buf, s.next, SEMI);
      visit({ type: asKey ? 'key' : 'string', tokenStart: pos, tokenEnd: next, start: s.start, end: s.end });
      return next;
    }
    case 0x45: // E, an enum case
      return expect(buf, readQuoted(buf, p).next, SEMI);
    case 0x61: { // a
      const [count, afterCount] = readLength(buf, p);
      return walkMembers(buf, expect(buf, afterCount, COLON), count, visit, depth);
    }
    case 0x4f: { // O
      const cls = readQuoted(buf, p);
      const [count, afterCount] = readLength(buf, expect(buf, cls.next, COLON));
      return walkMembers(buf, expect(buf, afterCount, COLON), count, visit, depth);
    }
    case 0x43: { // C, a custom Serializable payload: the format inside belongs to the class
      const cls = readQuoted(buf, p);
      const [len, afterLen] = readLength(buf, expect(buf, cls.next, COLON));
      p = expect(buf, expect(buf, afterLen, COLON), OPEN);
      const end = p + len;
      if (end >= buf.length) throw new ParseError('custom payload longer than the data');
      visit({ type: 'custom', tokenStart: pos, tokenEnd: end + 1, start: p, end });
      return expect(buf, end, CLOSE);
    }
    default:
      throw new ParseError(`unknown type at ${pos}`);
  }
}

function walkMembers(buf, pos, count, visit, depth) {
  let p = expect(buf, pos, OPEN);
  for (let i = 0; i < count; i++) {
    const t = buf[p];
    if (t !== 0x69 && t !== 0x73) throw new ParseError(`bad array key at ${p}`);
    p = walk(buf, p, visit, depth + 1, true);
    p = walk(buf, p, visit, depth + 1, false);
  }
  return expect(buf, p, CLOSE);
}

/** Parse the whole buffer as one serialized value. Returns the tokens, or null when it is not valid. */
export function parseSerialized(buf, depth = 0) {
  const tokens = [];
  try {
    const end = walk(buf, 0, (t) => tokens.push(t), depth, false);
    return end === buf.length ? tokens : null;
  } catch (err) {
    if (err instanceof ParseError) return null;
    throw err;
  }
}

/** Build a string token with the correct byte length. */
export function stringToken(content) {
  return Buffer.concat([Buffer.from(`s:${content.length}:"`), content, Buffer.from('";')]);
}
