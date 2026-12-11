// Reading and rewriting whole dump files, one statement at a time.

import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { StatementSplitter, describe, rewriteValues } from './sql.js';

const NEW_COLLATION = /\b(?:utf8(?:mb3|mb4)?_)?(?:0900_[a-z0-9_]+|(?:[a-z0-9]+_)?uca1400_[a-z0-9_]+)\b/g;
const NEW_ONLY = new RegExp(NEW_COLLATION.source);
// What a dump needs from the database server that will read it.
const COLLATION_USE = /\b(?:COLLATE\s*=?\s*|COLLATION_(?:CONNECTION|DATABASE)\s*=\s*)`?([A-Za-z0-9_]+)`?/gi;
const CHARSET_USE = /\b(?:CHARSET\s*=?\s*|CHARACTER\s+SET\s*=?\s*|SET\s+NAMES\s+|CHARACTER_SET_(?:CLIENT|RESULTS|CONNECTION|DATABASE)\s*=\s*)`?([A-Za-z0-9_]+)`?/gi;
const ENGINE_USE = /\bENGINE\s*=\s*`?([A-Za-z0-9_]+)`?/gi;
const DEFINER = /\bDEFINER\s*=\s*`(?:[^`]|``)*`@`(?:[^`]|``)*`/g;
const SANDBOX_LINE = /^\s*\/\*M!999999\\- enable the sandbox mode \*\/[^\n]*\n/;

/** utf8 is the old name of utf8mb3; servers list one and accept both. */
export const canonicalName = (name) => name.toLowerCase().replace(/^utf8(_|$)/, 'utf8mb3$1');

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Older collations that could stand in for a new one, best first. */
function olderCandidates(name) {
  const mb3 = /^utf8(mb3)?_/.test(name);
  const charsets = mb3 ? ['utf8mb3', 'utf8'] : ['utf8mb4'];
  const kinds = /_bin$|_as_cs$/.test(name) ? ['bin'] : ['unicode_520_ci', 'unicode_ci', 'general_ci'];
  return charsets.flatMap((cs) => kinds.map((kind) => `${cs}_${kind}`));
}

/**
 * Which of the collations a dump uses does the server not know, and which older ones could replace them?
 * Only the new MySQL (0900) and MariaDB (uca1400) families are replaced; anything else unknown stays missing.
 * @param {Iterable<string>} used
 * @param {Set<string>} available  canonical names the server lists
 */
export function chooseCollations(used, available) {
  const replace = new Map();
  const missing = [];
  for (const name of used) {
    if (available.has(canonicalName(name))) continue;
    const newer = NEW_ONLY.test(name);
    const stand = newer ? olderCandidates(name).find((c) => available.has(canonicalName(c))) : undefined;
    if (stand) replace.set(name, stand);
    else missing.push(name);
  }
  return { replace, missing };
}

/** Drop MariaDB's sandbox line from the start of a dump. MySQL cannot read it. */
export function dropSandboxLine(buf) {
  const m = SANDBOX_LINE.exec(buf.toString('latin1', 0, 256));
  return m ? buf.subarray(m[0].length) : buf;
}

/** For a pipeline: copies a dump and removes the sandbox line from its start. */
export async function* withoutSandboxLine(source) {
  let head = Buffer.alloc(0);
  let started = false;
  for await (const chunk of source) {
    if (started) {
      yield chunk;
      continue;
    }
    head = Buffer.concat([head, chunk]);
    if (head.length < 256) continue;
    started = true;
    yield dropSandboxLine(head);
  }
  if (!started && head.length) yield dropSandboxLine(head);
}

export async function isGzip(file) {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } finally {
    await handle.close();
  }
}

/**
 * Walk a dump and optionally write a rewritten copy.
 *
 * @param {string} input  .sql or .sql.gz
 * @param {string|null} output  file to write (gzip when it ends in .gz), or null to only read
 * @param {object} [options]
 *   replacer            from createReplacer()
 *   includeGuid         also rewrite wp_posts.guid
 *   convertCollations   Map of collation name -> the older one to write instead (see chooseCollations)
 *   stripDefiner        remove DEFINER=... from triggers and views, which another host refuses
 */
export async function processDump(input, output, options = {}) {
  const { replacer = null, includeGuid = false, convertCollations = null, stripDefiner = false } = options;
  const report = {
    tables: new Map(), // name -> { columns, rows, created }
    collations: new Set(), // every collation, character set and engine the dump asks the server for
    charsets: new Set(),
    engines: new Set(),
    issues: new Map(), // "code|table|column" -> count
    guidSkipped: 0,
    complete: false,
  };
  const convert = convertCollations?.size
    ? {
      replace: new Map([...convertCollations].map(([a, b]) => [a.toLowerCase(), b])),
      pattern: new RegExp(`\\b(?:${[...convertCollations.keys()].map(escapeRegExp).join('|')})\\b`, 'gi'),
    }
    : null;
  const note = (code, table = '', column = '') => {
    const key = `${code}|${table}|${column}`;
    report.issues.set(key, (report.issues.get(key) ?? 0) + 1);
  };
  const tableInfo = (name) => {
    if (!report.tables.has(name)) report.tables.set(name, { columns: [], rows: 0, created: false });
    return report.tables.get(name);
  };

  function insert(stmt, info) {
    const table = tableInfo(info.table);
    const columns = info.columns ?? table.columns;
    const isPosts = /posts$/i.test(info.table);
    if (isPosts && !includeGuid && replacer && !columns.length) {
      throw new Error(`Cannot tell which column of ${info.table} is the guid. Export the dump with column names (--complete-insert)`);
    }
    const result = rewriteValues(stmt, info.valuesAt, (value, index) => {
      if (!replacer) return value;
      const column = columns[index] ?? `#${index + 1}`;
      if (isPosts && !includeGuid && column.toLowerCase() === 'guid') {
        if (replacer.contains(value)) report.guidSkipped++;
        return value;
      }
      const issues = new Set();
      const next = replacer.value(value, issues);
      for (const code of issues) note(code, info.table, column);
      return next;
    });
    table.rows += result.rows;
    return result.stmt;
  }

  function statement(stmt, first) {
    if (first) {
      // PowerShell's ">" writes UTF-16, which would pass through with nothing replaced.
      if ((stmt[0] === 0xff && stmt[1] === 0xfe) || (stmt[0] === 0xfe && stmt[1] === 0xff)) {
        throw new Error('The dump is UTF-16 text. Export it again with mysqldump --result-file=FILE');
      }
      if (stmt[0] === 0xef && stmt[1] === 0xbb && stmt[2] === 0xbf) stmt = stmt.subarray(3);
      stmt = dropSandboxLine(stmt); // MariaDB writes it; MySQL cannot read it
    }
    const info = describe(stmt);
    if (info.kind === 'insert') return insert(stmt, info);
    if (info.kind === 'create') {
      const table = tableInfo(info.table);
      table.columns = info.columns;
      table.created = true;
    }
    const code = stmt.subarray(info.code);
    if (replacer && replacer.contains(code)) note('outside-insert', info.table ?? '');
    const text = code.toString('latin1');
    for (const m of text.matchAll(COLLATION_USE)) report.collations.add(m[1].toLowerCase());
    for (const m of text.matchAll(NEW_COLLATION)) report.collations.add(m[0].toLowerCase());
    for (const m of text.matchAll(CHARSET_USE)) report.charsets.add(m[1].toLowerCase());
    for (const m of text.matchAll(ENGINE_USE)) report.engines.add(m[1].toLowerCase());
    let changed = text;
    if (convert) changed = changed.replace(convert.pattern, (name) => convert.replace.get(name.toLowerCase()) ?? name);
    if (stripDefiner && /^(?:CREATE|DEFINER)\b/i.test(text)) changed = changed.replace(DEFINER, '');
    if (changed === text) return stmt;
    return Buffer.concat([stmt.subarray(0, info.code), Buffer.from(changed, 'latin1')]);
  }

  async function* walk(source) {
    const splitter = new StatementSplitter();
    let first = true;
    let tail = Buffer.alloc(0);
    function* handle(pieces) {
      for (const piece of pieces) {
        yield statement(piece, first);
        first = false;
      }
    }
    for await (const chunk of source) {
      tail = Buffer.concat([tail, chunk.subarray(-200)]).subarray(-200);
      yield* handle(splitter.push(chunk));
    }
    yield* handle(splitter.end());
    report.complete = /\n-- Dump completed[^\n]*\s*$/.test(tail.toString('latin1'));
  }

  const stages = [createReadStream(input)];
  if (await isGzip(input)) stages.push(createGunzip());
  stages.push(walk);
  if (output === null) {
    await pipeline(...stages, new Writable({ write: (chunk, encoding, done) => done() }));
    return report;
  }
  const part = `${output}.part`;
  if (output.endsWith('.gz')) stages.push(createGzip());
  stages.push(createWriteStream(part, { mode: 0o600 }));
  try {
    await pipeline(...stages);
    await rename(part, output);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
  return report;
}

/** WordPress table prefixes found among table names, and whether this is a multisite network. */
export function wordpressLayout(names) {
  const set = new Set(names);
  const prefixes = names
    .filter((n) => n.endsWith('options') && set.has(`${n.slice(0, -7)}posts`))
    .map((n) => n.slice(0, -7));
  const multisite = prefixes.some((p) => set.has(`${p}blogs`) && set.has(`${p}site`));
  return { prefixes, multisite };
}
