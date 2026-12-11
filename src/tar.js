// A small tar reader and writer (GNU style names), so that this computer needs no tar program.

const BLOCK = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const padding = (n) => (BLOCK - (n % BLOCK)) % BLOCK;

class ByteReader {
  #iterator;
  #chunk = Buffer.alloc(0);

  constructor(source) {
    this.#iterator = source[Symbol.asyncIterator]();
  }

  async *take(n) {
    while (n > 0) {
      if (!this.#chunk.length) {
        const { value, done } = await this.#iterator.next();
        if (done) throw new Error('The archive is cut off');
        this.#chunk = value;
        continue;
      }
      const piece = this.#chunk.subarray(0, n);
      this.#chunk = this.#chunk.subarray(piece.length);
      n -= piece.length;
      yield piece;
    }
  }

  async read(n) {
    const parts = [];
    for await (const piece of this.take(n)) parts.push(piece);
    return Buffer.concat(parts);
  }

  /** Read whatever follows the end marker, so that the producer can finish. */
  async drain() {
    while (!(await this.#iterator.next()).done);
  }
}

function number(field) {
  if (field[0] & 0x80) {
    let n = field[0] & 0x7f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i];
    return n;
  }
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (text && !/^[0-7]+$/.test(text)) throw new Error('The archive has a damaged header');
  return text ? parseInt(text, 8) : 0;
}

function text(field) {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end);
}

function decodeName(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(`A file name is not valid UTF-8: ${bytes.toString('latin1')}`);
  }
}

function checksum(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum;
}

function paxRecords(data) {
  const out = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(32, at);
    const length = Number(data.toString('latin1', at, space));
    if (space === -1 || !Number.isInteger(length) || length <= 0) throw new Error('The archive has a damaged header');
    const record = data.subarray(space + 1, at + length - 1);
    const eq = record.indexOf(61);
    out[record.toString('latin1', 0, eq)] = record.subarray(eq + 1);
    at += length;
  }
  return out;
}

const TYPES = { 0: 'file', '\0': 'file', 7: 'file', 1: 'hardlink', 2: 'symlink', 5: 'directory' };

/**
 * Read a tar stream. Yields { name, type, size, mode, mtime, content }.
 * `content` is an async iterator of the file bytes; what is not consumed is skipped.
 */
export async function* readTar(source) {
  const reader = new ByteReader(source);
  let longName = null;
  let pax = null;
  for (;;) {
    const header = await reader.read(BLOCK);
    if (header.every((b) => b === 0)) {
      const second = await reader.read(BLOCK);
      if (!second.every((b) => b === 0)) throw new Error('The archive has a damaged end');
      await reader.drain();
      return;
    }
    if (number(header.subarray(148, 156)) !== checksum(header)) throw new Error('The archive has a damaged header');
    const flag = String.fromCharCode(header[156]);
    let size = number(header.subarray(124, 136));

    if (flag === 'L' || flag === 'K' || flag === 'x' || flag === 'g') {
      if (size > 1 << 20) throw new Error('The archive has an oversized header');
      const data = await reader.read(size);
      await reader.read(padding(size));
      if (flag === 'L') longName = text(data);
      if (flag === 'x') pax = paxRecords(data);
      continue;
    }

    let nameBytes = text(header.subarray(0, 100));
    const posix = header.toString('latin1', 257, 263) === 'ustar\0';
    const prefix = posix ? text(header.subarray(345, 500)) : Buffer.alloc(0);
    if (prefix.length) nameBytes = Buffer.concat([prefix, Buffer.from('/'), nameBytes]);
    if (longName) nameBytes = longName;
    if (pax?.path) nameBytes = pax.path;
    if (pax?.size) size = Number(pax.size.toString('latin1'));
    longName = pax = null;

    const type = TYPES[flag];
    if (!type) throw new Error(`The archive holds an entry this tool does not read (type ${flag})`);
    if (type === 'directory') size = 0;

    let left = size;
    const content = (async function* () {
      for await (const piece of reader.take(left)) {
        left -= piece.length;
        yield piece;
      }
    })();
    yield {
      name: decodeName(nameBytes),
      type,
      size,
      mode: number(header.subarray(100, 108)),
      mtime: number(header.subarray(136, 148)),
      content,
    };
    // Skip anything the caller left unread.
    if (left > 0) for await (const piece of reader.take(left)) left -= piece.length;
    await reader.read(padding(size));
  }
}

function header(name, size, mode, mtime, flag) {
  const h = Buffer.alloc(BLOCK);
  const octal = (value, at, width) => h.write(`${value.toString(8).padStart(width - 1, '0')}\0`, at, 'latin1');
  name.copy(h, 0, 0, Math.min(name.length, 100));
  octal(mode & 0o777, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  if (size < 8 ** 11) octal(size, 124, 12);
  else {
    let n = size;
    for (let i = 135; i > 124; i--) {
      h[i] = n % 256;
      n = Math.floor(n / 256);
    }
    h[124] = 0x80;
  }
  octal(Math.max(0, Math.floor(mtime)), 136, 12);
  h.write(flag, 156, 'latin1');
  h.write('ustar  \0', 257, 'latin1');
  octal(checksum(h), 148, 8);
  return h;
}

/** Write a tar stream from { name, size, mode, mtime, content } files. */
export async function* writeTar(entries) {
  for await (const entry of entries) {
    const name = Buffer.from(entry.name);
    if (name.length > 100) {
      const long = Buffer.concat([name, Buffer.alloc(1)]);
      yield header(Buffer.from('././@LongLink'), long.length, 0o644, 0, 'L');
      yield long;
      if (padding(long.length)) yield Buffer.alloc(padding(long.length));
    }
    yield header(name, entry.size, entry.mode, entry.mtime, '0');
    let written = 0;
    for await (const chunk of entry.content) {
      written += chunk.length;
      yield chunk;
    }
    if (written !== entry.size) throw new Error(`The file changed while it was being read: ${entry.name}`);
    if (padding(entry.size)) yield Buffer.alloc(padding(entry.size));
  }
  yield Buffer.alloc(BLOCK * 2);
}
