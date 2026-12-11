#!/usr/bin/env node
// Stands in for ssh in a test of error messages: the "host" sends an archive with a name that would land
// outside wp-content, keeps sending, and then stops with an error of its own.

import { Readable } from 'node:stream';
import { writeTar } from '../../src/tar.js';

process.stderr.write('tar: stand-in write error\n');
const entry = { name: 'etc/evil.txt', size: 4, mode: 0o644, mtime: 0, content: Readable.from([Buffer.from('evil')]) };
process.stdout.on('error', () => process.exit(2));
for await (const chunk of writeTar([entry][Symbol.iterator]())) {
  if (!process.stdout.write(chunk)) await new Promise((resolve) => process.stdout.once('drain', resolve));
}
for (let i = 0; i < 2000; i++) {
  if (!process.stdout.write(Buffer.alloc(65536))) await new Promise((resolve) => process.stdout.once('drain', resolve));
}
process.exit(3);
