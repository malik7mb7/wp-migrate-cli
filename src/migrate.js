// The two operations that change a site: migrate and restore. Both back up the target first.

import { readdirSync, rmSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import {
  createBackup, dumpAndVerify, archiveAndVerify, onInterrupt, privateFolder, stamp, verifyBackup, DB_FILE, FILES_FILE,
} from './backup.js';
import { getSite } from './config.js';
import { canonicalName, chooseCollations, processDump, wordpressLayout } from './dump.js';
import { windowsProblem } from './files.js';
import { createReplacer, urlPairs, pathPairs, ISSUE_TEXT } from './replace.js';
import { connect } from './transport.js';

const num = (n) => n.toLocaleString('en-US');
const count = (n, word, plural = `${word}s`) => `${num(n)} ${n === 1 ? word : plural}`;

/** Lines that describe what the rewrite of a dump did. */
export function replaceSummary(report, stats) {
  const tables = [...report.tables.values()];
  const rows = tables.reduce((sum, t) => sum + t.rows, 0);
  const lines = [
    `Database: ${count(tables.length, 'table')}, ${count(rows, 'row')}.`,
    `Replaced: ${count(stats.replaced, 'match', 'matches')}. Serialized values rewritten with new lengths: ${num(stats.serialized)}.`,
  ];
  if (report.guidSkipped) lines.push(`Kept: ${count(report.guidSkipped, 'guid value')} (WordPress guids are never changed).`);
  if (stats.longerName) lines.push(`Kept: ${count(stats.longerName, 'match', 'matches')} inside a longer name.`);
  if (stats.ambiguous) {
    lines.push(`Kept: ${count(stats.ambiguous, 'backslash', 'backslashes')} after a Windows folder that may be a line break or another escape, not a folder.`);
  }
  for (const [key, times] of report.issues) {
    const [code, table, column] = key.split('|');
    const where = [table, column].filter(Boolean).join('.') || 'the dump';
    lines.push(`Warning: ${where}: ${ISSUE_TEXT[code]} (${times}).`);
  }
  return lines;
}

/** `user@Host.` and `host` are the same machine. */
const sshHost = (ssh) => ssh.slice(ssh.lastIndexOf('@') + 1).toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');

/** Folder names compared the way the machine would: ./ and // removed, and on this computer letter case ignored. */
function folderKey(site) {
  if (site.ssh) return posix.normalize(site.path).replace(/(.)\/+$/, '$1');
  return resolve(site.path).replace(/\\/g, '/').toLowerCase();
}

/** Do two entries of the configuration obviously name the same site or database? */
export function sameTarget(a, b) {
  if (Boolean(a.ssh) !== Boolean(b.ssh)) return false;
  if (a.ssh && (sshHost(a.ssh) !== sshHost(b.ssh) || (a.port ?? 22) !== (b.port ?? 22))) return false;
  // The same database name means the same database only when it is reached the same way.
  const reach = (s) => JSON.stringify([s.mysql, s.defaultsFile]);
  return folderKey(a) === folderKey(b) || (a.database === b.database && reach(a) === reach(b));
}

/** What the machines themselves say: aliases, symbolic links and other spellings of one folder show up here. */
export async function sameMachineFolder(a, b) {
  const [x, y] = await Promise.all([a.identity(), b.identity()]);
  const key = (s) => (a.site.ssh ? s : s.replace(/\\/g, '/').toLowerCase());
  return x.host === y.host && key(x.real) === key(y.real);
}

const SAME_SITE = 'The source and the destination point to the same site or database';

/** Stop before anything is changed when the destination could not use this database. */
function checkLayout({ sourceReport, targetTables, fromName, toName, allowPrefixMismatch, allowEmptyDestination }) {
  const layout = wordpressLayout([...sourceReport.tables.keys()]);
  if (layout.multisite) throw new Error(`"${fromName}" is a multisite network. Version 0.1 does not move networks`);
  if (!layout.prefixes.length) throw new Error(`No WordPress tables were found in the database of "${fromName}"`);
  const target = wordpressLayout(targetTables);
  if (target.multisite) throw new Error(`"${toName}" is a multisite network. Version 0.1 does not move networks`);
  if (!target.prefixes.length && !allowEmptyDestination) {
    throw new Error(
      `The database of "${toName}" holds no WordPress tables. Check that "database" in the configuration names the right database, `
      + 'because every table in it will be replaced. If it is a new, empty database, add --allow-empty-destination',
    );
  }
  const shared = layout.prefixes.find((p) => target.prefixes.includes(p));
  if (shared === undefined && target.prefixes.length && !allowPrefixMismatch) {
    throw new Error(
      `Table prefix differs: "${fromName}" uses ${layout.prefixes.join(', ')} and "${toName}" uses ${target.prefixes.join(', ')}. `
      + 'WordPress there would ignore the new tables. Set $table_prefix in its wp-config.php, then use --allow-prefix-mismatch',
    );
  }
  return shared ?? layout.prefixes[0];
}

/**
 * Compare what the dump needs with what the destination server can read, before anything is written.
 * Returns the collations to write instead (empty when none).
 */
function checkServer({ report, support, toName, compatCollation }) {
  const names = (list) => list.join(', ');
  const charsets = [...report.charsets].filter((c) => !support.charsets.has(canonicalName(c)));
  if (charsets.length) throw new Error(`The database server of "${toName}" does not know the character set ${names(charsets)}. Nothing was changed`);
  const engines = [...report.engines].filter((e) => !support.engines.has(e));
  if (engines.length) throw new Error(`The database server of "${toName}" does not offer the storage engine ${names(engines)}. Nothing was changed`);
  const { replace, missing } = chooseCollations(report.collations, support.collations);
  if (missing.length) {
    throw new Error(`The database server of "${toName}" does not know the collation ${names(missing)}, and no older one can stand in for it. Nothing was changed`);
  }
  if (replace.size && !compatCollation) {
    throw new Error(`The database server of "${toName}" does not know these collations: ${names([...replace.keys()])}. Add --compat-collation to use older ones`);
  }
  return replace;
}

/** A last look at the result. A failure here does not undo a finished import. */
async function reportAddress(target, prefix, log) {
  if (!/^[A-Za-z0-9_$]*$/.test(prefix)) return;
  try {
    const url = (await target.query(`SELECT option_value FROM \`${prefix}options\` WHERE option_name = 'siteurl'`)).trim();
    log(`The destination database now has the address ${url}`);
  } catch (err) {
    log(`Warning: the import finished, but the address could not be read back: ${err.message}`);
  }
}

export function checkWindowsNames(names) {
  const seen = new Map();
  for (const name of names) {
    const problem = windowsProblem(name);
    if (problem) throw new Error(`Cannot write to Windows: ${name} ${problem}`);
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new Error(`Cannot write to Windows: ${seen.get(lower)} and ${name} differ only in letter case`);
    seen.set(lower, name);
  }
}

export async function migrate(config, fromName, toName, options = {}) {
  const {
    overwrite = false, db = true, files = true, includeGuid = false, compatCollation = false,
    allowPrefixMismatch = false, allowEmptyDestination = false, configFile, log = () => {}, deps = {},
  } = options;
  const from = getSite(config, fromName);
  const to = getSite(config, toName);
  if (fromName === toName || sameTarget(from, to)) throw new Error(SAME_SITE);
  const source = connect(from, deps);
  const target = connect(to, deps);

  for (const c of files ? [source, target] : []) {
    if (!await c.hasWordPressFolder()) throw new Error(`No wp-content folder in the path of site "${c.site.name}"`);
  }
  if (await sameMachineFolder(source, target)) throw new Error(`${SAME_SITE} (the two paths lead to the same folder)`);

  const work = await privateFolder(join(config.backupDir, `${stamp()}-${fromName}-to-${toName}`));
  const dump = join(work, 'source.sql.gz');
  const rewritten = join(work, 'rewritten.sql.gz');
  const archive = join(work, 'source-files.tar.gz');
  const result = { applied: false, backup: null };
  // Copies of the source and half-written files go; a finished backup of the destination stays.
  const cleanWork = () => {
    for (const name of readdirSync(work)) {
      if (result.backup && (name === 'destination-backup' || name === '.gitignore')) continue;
      rmSync(join(work, name), { recursive: true, force: true });
    }
    if (!result.backup) rmSync(work, { recursive: true, force: true });
  };
  const release = onInterrupt(cleanWork, deps.exit);
  try {
    let prefix = null;
    let convert = null;
    if (db) {
      log(`Reading the database of "${fromName}"...`);
      const targetTables = await target.tables();
      const support = await target.serverSupport();
      const sourceReport = await dumpAndVerify(source, dump);
      prefix = checkLayout({ sourceReport, targetTables, fromName, toName, allowPrefixMismatch, allowEmptyDestination });
      convert = checkServer({ report: sourceReport, support, toName, compatCollation });

      const replacer = createReplacer([...urlPairs(from.url, to.url), ...pathPairs(from.path, to.path)]);
      const report = await processDump(dump, rewritten, { replacer, includeGuid, stripDefiner: true, convertCollations: convert });
      for (const line of replaceSummary(report, replacer.stats)) log(line);
      if (convert.size) log(`Collations changed to older ones: ${[...convert].map(([a, b]) => `${a} -> ${b}`).join(', ')}.`);
    }

    let sourceFiles = [];
    if (files) {
      sourceFiles = await source.listFiles();
      log(`Files: ${count(sourceFiles.length, 'file')} in wp-content.`);
      if (!to.ssh && process.platform === 'win32') checkWindowsNames(sourceFiles);
    }

    if (!overwrite) {
      log(`Dry run: nothing on "${toName}" was changed. Add --overwrite to apply.`);
      return result;
    }

    if (files) {
      log(`Copying the files of "${fromName}"...`);
      await archiveAndVerify(source, archive);
    }

    log(`Backing up "${toName}"...`);
    const backup = join(work, 'destination-backup');
    await createBackup(target, backup, { db, files, exit: deps.exit });
    result.backup = backup;
    log(`Backup verified: ${backup}`);

    // The database goes first. It is the part that can fail halfway, and while it has not finished the files are untouched.
    let step = 'the database';
    try {
      if (db) {
        log(`Importing the database into "${toName}"...`);
        await target.importDatabase(rewritten);
      }
      if (files) {
        step = 'the files';
        log(`Writing files to "${toName}"...`);
        await target.loadArchive(archive);
      }
    } catch (err) {
      const option = configFile ? ` --config "${configFile}"` : '';
      const state = step === 'the database'
        ? 'The database import did not finish and the files were not touched'
        : `${db ? 'The database was imported, but ' : ''}the files were only partly written`;
      throw new Error(`${err.message}\n${state}. "${toName}" may be half updated. Put it back with: wp-migrate restore "${backup}" ${toName} --overwrite${option}`);
    }
    result.applied = true;
    if (db) await reportAddress(target, prefix, log);
    log('Done.');
    return result;
  } finally {
    release();
    cleanWork();
  }
}

export async function restore(config, dir, siteName, options = {}) {
  const { overwrite = false, noSafetyBackup = false, confirm, log = () => {}, deps = {} } = options;
  const site = getSite(config, siteName);
  const manifest = await verifyBackup(dir);
  if (manifest.site !== siteName) throw new Error(`This backup belongs to "${manifest.site}", not to "${siteName}"`);
  const db = options.db !== false && Boolean(manifest.db);
  const files = options.files !== false && Boolean(manifest.files);
  if (!db && !files) throw new Error('This backup does not hold what was asked for');
  log(`The backup of "${siteName}" from ${manifest.created} is intact: ${[db && 'database', files && 'files'].filter(Boolean).join(' and ')}.`);
  // The setup may have changed since the backup was made. Say so before anything is written.
  for (const key of ['database', 'url', 'path']) {
    const was = manifest.origin?.[key];
    if (was !== undefined && was !== site[key]) {
      log(`Warning: the backup was made when the ${key} of "${siteName}" was ${was}. The configuration now says ${site[key]}.`);
    }
  }
  if (!overwrite) {
    log('Dry run: nothing was changed. Add --overwrite to restore.');
    return { applied: false, backup: null };
  }
  if (noSafetyBackup && confirm !== siteName) {
    throw new Error(`--no-safety-backup puts the backup back without saving the current state of "${siteName}" first. Add --confirm ${siteName} to say you mean it`);
  }
  const target = connect(site, deps);
  const safety = join(config.backupDir, `${stamp()}-${siteName}-before-restore`);
  if (noSafetyBackup) {
    log(`Warning: the current state of "${siteName}" is not saved. It cannot be brought back after this restore.`);
  } else {
    log(`Backing up the current state of "${siteName}"...`);
    try {
      await createBackup(target, safety, { db, files, exit: deps.exit });
    } catch (err) {
      throw new Error(
        `The current state of "${siteName}" could not be saved first: ${err.message}\n`
        + `Nothing was changed. If you accept losing the current state, run again with --no-safety-backup --confirm ${siteName}`,
      );
    }
    log(`Backup verified: ${safety}`);
  }
  try {
    if (db) await target.importDatabase(join(dir, DB_FILE));
    if (files) await target.loadArchive(join(dir, FILES_FILE));
  } catch (err) {
    throw new Error(`${err.message}\n"${siteName}" may be half restored.${noSafetyBackup ? '' : ` The state before this attempt is in ${safety}`}`);
  }
  log('Restored. Files and tables that were added after the backup are still there.');
  return { applied: true, backup: noSafetyBackup ? null : safety };
}
