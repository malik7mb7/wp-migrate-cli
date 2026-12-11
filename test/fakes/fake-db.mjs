#!/usr/bin/env node
// Stands in for both mysql and mysqldump in the tests. The "database" is a made-up dump in a folder.
//   node fake-db.mjs <folder> mysql|mysqldump [the usual arguments]

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [folder, program, ...args] = process.argv.slice(2);
const dumpFile = join(folder, 'dump.sql');
const flag = (name) => existsSync(join(folder, name));
appendFileSync(join(folder, 'calls.log'), `${JSON.stringify([program, ...args])}\n`);

const dump = () => readFileSync(dumpFile, 'utf8');
const tables = () => [
  ...[...dump().matchAll(/^CREATE TABLE `([^`]+)`/gm)].map((m) => m[1]),
  ...(flag('extra-table') ? [readFileSync(join(folder, 'extra-table'), 'utf8')] : []),
];

if (args.includes('--version')) {
  process.stdout.write(`${program}  Ver 10.19 (stand-in)\n`);
} else if (program === 'mysqldump') {
  const text = dump();
  if (flag('cut-export')) process.stdout.write(text.slice(0, text.lastIndexOf('-- Dump completed')));
  else process.stdout.write(text);
} else if (args.includes('-e')) {
  const sql = args[args.indexOf('-e') + 1];
  if (sql === 'SHOW FULL TABLES') process.stdout.write(tables().map((t) => `${t}\tBASE TABLE\n`).join(''));
  else if (sql === 'SELECT VERSION()') {
    process.stdout.write(`${flag('version') ? readFileSync(join(folder, 'version'), 'utf8') : '10.11.6-MariaDB'}\n`);
  } else if (sql === 'SHOW COLLATION') {
    const version = flag('version') ? readFileSync(join(folder, 'version'), 'utf8') : '10.11.6-MariaDB';
    const known = flag('collations')
      ? readFileSync(join(folder, 'collations'), 'utf8').split(/\r?\n/).filter(Boolean)
      : [
        'utf8mb4_unicode_ci', 'utf8mb4_unicode_520_ci', 'utf8mb4_general_ci', 'utf8mb4_bin', 'utf8mb3_general_ci', 'utf8mb3_bin',
        'latin1_swedish_ci', 'binary',
        ...(/^8\./.test(version) ? ['utf8mb4_0900_ai_ci', 'utf8mb4_0900_as_cs', 'utf8mb4_0900_bin'] : []),
        ...(/MariaDB/.test(version) && /^(?:11\.[4-9]|1[2-9]\.)/.test(version) ? ['utf8mb4_uca1400_ai_ci', 'utf8mb4_uca1400_as_cs'] : []),
      ];
    process.stdout.write(known.map((n) => `${n}\t${n === 'binary' ? 'binary' : n.split('_')[0]}\t1\tYes\tYes\t8\n`).join(''));
  } else if (sql === 'SHOW ENGINES') {
    const engines = flag('engines') ? readFileSync(join(folder, 'engines'), 'utf8').split(/\r?\n/).filter(Boolean) : ['InnoDB', 'MyISAM', 'MEMORY'];
    process.stdout.write(engines.map((n, i) => `${n}\t${i ? 'YES' : 'DEFAULT'}\tstand-in\tYES\tYES\tYES\n`).join(''));
  } else if (sql.includes("option_name = 'siteurl'")) {
    process.stdout.write(`${/'siteurl','((?:[^'\\]|\\.)*)'/.exec(dump())?.[1] ?? ''}\n`);
  } else {
    process.stderr.write('ERROR 1064: unknown query\n');
    process.exit(1);
  }
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  if (flag('fail-import')) {
    process.stderr.write('ERROR 1114 (HY000) at line 3: The table is full\n');
    process.exit(1);
  }
  writeFileSync(dumpFile, Buffer.concat(chunks));
}
