#!/usr/bin/env node
// Stands in for ssh in the tests: nothing leaves this computer. The command that would run on the
// host is run by a local POSIX shell, so quoting, tar and find are exercised for real.
//   node fake-ssh.mjs <log file> [ssh options] -- host command

import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [log, ...args] = process.argv.slice(2);
appendFileSync(log, `${JSON.stringify(args)}\n`);
const command = args[args.indexOf('--') + 2];
const shell = spawn('sh', ['-c', `PATH=/usr/bin:/bin:$PATH; export PATH; ${command}`], { stdio: 'inherit' });
shell.on('close', (code) => {
  process.exitCode = code ?? 1;
});
