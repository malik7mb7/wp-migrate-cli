// Just enough SQL to walk a mysqldump file: split it into statements without changing
// a byte, and rewrite the strings inside INSERT statements.

export const MAX_STATEMENT_BYTES = 512 * 1024 * 1024;

const NL = 0x0a;
const SQ = 0x27;
const DQ = 0x22;
const BT = 0x60;
const BS = 0x5c;

const isSpace = (c) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
const SANDBOX = Buffer.from('/*M!999999\\- enable the sandbox mode */');

/**
 * Splits a byte stream into statements. Joining every returned piece gives back the input exactly.
 * Each piece is a statement with the blank lines and comments before it, up to its delimiter.
 */
export class StatementSplitter {
  #buf = Buffer.alloc(1 << 16);
  #len = 0;
  #start = 0;
  #pos = 0;
  #mode = 'code';
  #quote = 0;
  #hasCode = false;
  #delimiter = Buffer.from(';');

  push(chunk) {
    this.#append(chunk);
    return this.#scan(false);
  }

  /** Call once at the end. Throws when the dump stops in the middle of a statement. */
  end() {
    const out = this.#scan(true);
    if (this.#mode === 'quote' || this.#mode === 'block' || this.#hasCode) {
      throw new Error('The dump is cut off: it ends in the middle of a statement');
    }
    if (this.#len > this.#start) out.push(Buffer.from(this.#buf.subarray(this.#start, this.#len)));
    this.#start = this.#pos = this.#len;
    return out;
  }

  #append(chunk) {
    const used = this.#len - this.#start;
    const need = used + chunk.length;
    if (need > MAX_STATEMENT_BYTES) throw new Error('One statement in the dump is larger than 512 MB');
    if (this.#len + chunk.length > this.#buf.length) {
      let size = this.#buf.length;
      while (size < need * 2) size *= 2;
      const next = size === this.#buf.length ? this.#buf : Buffer.alloc(size);
      this.#buf.copy(next, 0, this.#start, this.#len);
      this.#buf = next;
      this.#pos -= this.#start;
      this.#start = 0;
      this.#len = used;
    }
    chunk.copy(this.#buf, this.#len);
    this.#len += chunk.length;
  }

  #emit(out, end) {
    out.push(Buffer.from(this.#buf.subarray(this.#start, end)));
    this.#start = this.#pos = end;
    this.#hasCode = false;
  }

  #scan(eof) {
    const out = [];
    const buf = this.#buf;
    const len = this.#len;
    // Leave a few bytes unread so that markers are never split between two chunks.
    const limit = eof ? len : len - SANDBOX.length;
    const next = (i) => (i < len ? buf[i] : -1);
    while (this.#pos < limit) {
      const i = this.#pos;
      const c = buf[i];
      if (this.#mode === 'quote') {
        if (c === BS && this.#quote !== BT) this.#pos = i + 2;
        else if (c === this.#quote) {
          if (next(i + 1) === c) this.#pos = i + 2;
          else {
            this.#mode = 'code';
            this.#pos = i + 1;
          }
        } else this.#pos = i + 1;
      } else if (this.#mode === 'line') {
        if (c === NL) this.#mode = 'code';
        this.#pos = i + 1;
      } else if (this.#mode === 'block') {
        if (c === 0x2a && next(i + 1) === 0x2f) {
          this.#mode = 'code';
          this.#pos = i + 2;
        } else this.#pos = i + 1;
      } else if (!this.#hasCode && isSpace(c)) {
        this.#pos = i + 1;
      } else if (c === this.#delimiter[0] && i + this.#delimiter.length <= len
        && buf.subarray(i, i + this.#delimiter.length).equals(this.#delimiter)) {
        this.#emit(out, i + this.#delimiter.length);
      } else if (c === 0x23 || (c === 0x2d && next(i + 1) === 0x2d && next(i + 2) <= 0x20)) {
        this.#mode = 'line';
        this.#pos = i + 1;
      } else if (c === 0x2f && next(i + 1) === 0x2a) {
        const executable = (next(i + 2) === 0x21 || (next(i + 2) === 0x4d && next(i + 3) === 0x21))
          && !buf.subarray(i, Math.min(len, i + SANDBOX.length)).equals(SANDBOX);
        if (executable) this.#hasCode = true;
        else this.#mode = 'block';
        this.#pos = i + 2;
      } else if (c === SQ || c === DQ || c === BT) {
        this.#mode = 'quote';
        this.#quote = c;
        this.#hasCode = true;
        this.#pos = i + 1;
      } else if (!this.#hasCode && (c | 32) === 0x64 && /^DELIMITER[ \t]/i.test(buf.toString('latin1', i, Math.min(len, i + 10)))) {
        const found = buf.indexOf(NL, i);
        const nl = found >= len ? -1 : found;
        if (nl === -1 && !eof) break;
        const end = nl === -1 ? len : nl + 1;
        const delimiter = buf.toString('latin1', i + 10, end).trim();
        if (!delimiter || delimiter.length > 8) throw new Error('Unsupported DELIMITER line in the dump');
        this.#delimiter = Buffer.from(delimiter, 'latin1');
        this.#emit(out, end);
      } else {
        this.#hasCode = true;
        this.#pos = i + 1;
      }
    }
    return out;
  }
}

/** Position of the first byte of real SQL, skipping blank lines and comments. */
export function codeStart(stmt) {
  let i = 0;
  while (i < stmt.length) {
    const c = stmt[i];
    if (isSpace(c)) i++;
    else if (c === 0x23 || (c === 0x2d && stmt[i + 1] === 0x2d && (i + 2 >= stmt.length || stmt[i + 2] <= 0x20))) {
      const nl = stmt.indexOf(NL, i);
      i = nl === -1 ? stmt.length : nl + 1;
    } else if (c === 0x2f && stmt[i + 1] === 0x2a) {
      const marker = /^\/\*M?!\d*[ \t]*/.exec(stmt.toString('latin1', i, i + 16));
      if (marker && !stmt.subarray(i, i + SANDBOX.length).equals(SANDBOX)) return i + marker[0].length;
      const end = stmt.indexOf('*/', i + 2);
      i = end === -1 ? stmt.length : end + 2;
    } else break;
  }
  return i;
}

const UNESCAPE = { 0x30: 0, 0x62: 8, 0x6e: 10, 0x72: 13, 0x74: 9, 0x5a: 26 };

/** Decode the quoted string that starts at `at`. Returns the bytes and the position after the closing quote. */
export function readString(buf, at) {
  const quote = buf[at];
  const parts = [];
  let from = at + 1;
  let i = from;
  while (i < buf.length) {
    const c = buf[i];
    if (c === BS) {
      parts.push(buf.subarray(from, i));
      const n = buf[i + 1];
      if (n in UNESCAPE) parts.push(Buffer.from([UNESCAPE[n]]));
      else if (n === 0x25 || n === 0x5f) parts.push(buf.subarray(i, i + 2)); // \% and \_ keep the backslash
      else parts.push(buf.subarray(i + 1, i + 2));
      i += 2;
      from = i;
    } else if (c === quote) {
      if (buf[i + 1] === quote) {
        parts.push(buf.subarray(from, i + 1));
        i += 2;
        from = i;
      } else {
        const last = buf.subarray(from, i);
        return { value: parts.length ? Buffer.concat([...parts, last]) : last, end: i + 1 };
      }
    } else i++;
  }
  throw new Error('Unterminated string in the dump');
}

const ESCAPE = new Map([[0, 0x30], [10, 0x6e], [13, 0x72], [BS, BS], [SQ, SQ], [DQ, DQ], [26, 0x5a]]);

/** Write bytes as a quoted SQL string the way mysqldump does. */
export function writeString(value) {
  const out = Buffer.alloc(value.length * 2 + 2);
  let n = 0;
  out[n++] = SQ;
  for (const c of value) {
    const e = ESCAPE.get(c);
    if (e === undefined) out[n++] = c;
    else {
      out[n++] = BS;
      out[n++] = e;
    }
  }
  out[n++] = SQ;
  return out.subarray(0, n);
}

const unquoteName = (s) => s.replace(/``/g, '`');
const NAME = '(?:`((?:[^`]|``)+)`|([A-Za-z0-9_$\\u0080-\\uffff]+))';
const INSERT_HEAD = /^(?:INSERT|REPLACE)\s+(?:(?:IGNORE|LOW_PRIORITY|DELAYED|HIGH_PRIORITY)\s+)*(?:INTO\s+)?/i;

/** What is this statement? Returns { kind, code, table?, columns?, valuesAt? }. */
export function describe(stmt) {
  const code = codeStart(stmt);
  const head = stmt.toString('latin1', code, code + 200);
  const insert = INSERT_HEAD.exec(head);
  if (insert) {
    // The table name and column list are short; decode a window big enough for them as UTF-8.
    const at = code + insert[0].length;
    const text = stmt.toString('utf8', at, at + 65536);
    const m = new RegExp(`^${NAME}\\s*(\\((?:\\s*\`(?:[^\`]|\`\`)+\`\\s*,?)+\\)\\s*)?VALUES?(?![A-Za-z_])`, 'i').exec(text);
    if (!m) throw new Error('The dump has an INSERT statement in a form this tool does not read');
    const columns = m[3] ? [...m[3].matchAll(/`((?:[^`]|``)+)`/g)].map((c) => unquoteName(c[1])) : null;
    return { kind: 'insert', code, table: unquoteName(m[1] ?? m[2]), columns, valuesAt: at + Buffer.byteLength(m[0]) };
  }
  if (/^CREATE\s+(?:TEMPORARY\s+)?TABLE\s/i.test(head)) {
    const text = stmt.toString('utf8', code);
    const m = new RegExp(`^CREATE\\s+(?:TEMPORARY\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${NAME}`, 'i').exec(text);
    if (!m) throw new Error('The dump has a CREATE TABLE statement in a form this tool does not read');
    const columns = [...text.matchAll(/^\s*`((?:[^`]|``)+)`\s/gm)].map((c) => unquoteName(c[1]));
    return { kind: 'create', code, table: unquoteName(m[1] ?? m[2]), columns };
  }
  if (/^(?:USE[\s`]|(?:CREATE|DROP|ALTER)\s+(?:DATABASE|SCHEMA)\b)/i.test(head)) {
    throw new Error('The dump switches or creates databases (USE / CREATE DATABASE). Export one database only');
  }
  if (/^SET\b/i.test(head)) {
    const text = stmt.toString('latin1', code, code + 1000);
    if (/SQL_MODE\s*=\s*'[^']*(?:NO_BACKSLASH_ESCAPES|ANSI)/i.test(text)) {
      throw new Error('The dump uses a SQL mode (ANSI or NO_BACKSLASH_ESCAPES) that this tool does not read');
    }
    if (/(?:NAMES|CHARACTER\s+SET|character_set_client\s*=)\s*['"]?(?:gbk|big5|sjis|cp932|gb18030|ucs2|utf16|utf32)/i.test(text)) {
      throw new Error('The dump uses a character set this tool cannot rewrite safely. Export it as utf8mb4');
    }
  }
  return { kind: 'other', code };
}

const isWord = (c) => c !== undefined && /[A-Za-z0-9_$]/.test(String.fromCharCode(c));

/**
 * Rewrite the values of one INSERT statement.
 * `change(value, columnIndex)` returns new bytes, or the same buffer to keep the original text.
 */
export function rewriteValues(stmt, valuesAt, change) {
  const parts = [];
  let done = 0;
  let depth = 0;
  let column = 0;
  let rows = 0;
  const edit = (from, to, text) => {
    parts.push(stmt.subarray(done, from), text);
    done = to;
  };
  for (let i = valuesAt; i < stmt.length;) {
    const c = stmt[i];
    if (c === SQ || c === DQ) {
      const { value, end } = readString(stmt, i);
      const hex = (stmt[i - 1] | 32) === 0x78 && !isWord(stmt[i - 2]); // X'4142'
      if (depth > 0) {
        const raw = hex ? Buffer.from(value.toString('latin1'), 'hex') : value;
        const next = change(raw, column);
        if (next !== raw) edit(i, end, hex ? Buffer.from(`'${next.toString('hex')}'`) : writeString(next));
      }
      i = end;
    } else if (c === 0x30 && stmt[i + 1] === 0x78 && !isWord(stmt[i - 1]) && depth > 0) { // 0x4142
      let end = i + 2;
      while (end < stmt.length && /[0-9a-fA-F]/.test(String.fromCharCode(stmt[end]))) end++;
      const raw = Buffer.from(stmt.toString('latin1', i + 2, end), 'hex');
      const next = change(raw, column);
      if (next !== raw) edit(i, end, Buffer.from(`0x${next.toString('hex')}`));
      i = end;
    } else {
      if (c === 0x28) {
        if (++depth === 1) {
          column = 0;
          rows++;
        }
      } else if (c === 0x29) depth--;
      else if (c === 0x2c && depth === 1) column++;
      i++;
    }
  }
  if (depth !== 0) throw new Error('Unbalanced brackets in an INSERT statement');
  if (!parts.length) return { stmt, rows };
  parts.push(stmt.subarray(done));
  return { stmt: Buffer.concat(parts), rows };
}
