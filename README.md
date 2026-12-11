# wp-migrate-cli

Move a WordPress site between your computer and hosting with one command, rewriting URLs and folder paths safely, including PHP serialized data.

```bash
wp-migrate migrate local live              # dry run: shows what would happen
wp-migrate migrate local live --overwrite  # back up "live", then apply
```

> **Status: version 0.1.0, not yet proven on real servers.** It has been tested only against stand-in programs and made-up database dumps. It has **never** been run against a real SSH host, a real cPanel account or a real MySQL or MariaDB server. Try it on a staging copy first, and keep your own backup as well.

wp-migrate-cli is an independent project. It is not affiliated with or endorsed by WP Migrate, WP Engine, the WordPress Foundation or WordPress.org.

## Why wp-migrate-cli

- **Works from Windows.** You need Node.js and `ssh`. You do not need Ruby or rsync.
- **Nothing to add on either end.** No PHP, WP-CLI or WordPress plugin is needed.
- **Serialized data stays valid.** String lengths are recalculated. Nothing is ever unserialized, so no PHP object is created from site data.
- **Dry run by default.** The destination changes only with `--overwrite`, and only after its backup is verified.
- **Honest report.** Values that cannot be rewritten safely are left as they are and listed.

## Should you use something else?

Often, yes.

| Tool | Choose it when | Keep in mind |
|---|---|---|
| [WP-CLI `wp search-replace`](https://developer.wordpress.org/cli/commands/search-replace/) | You only need to replace text, and WP-CLI runs where WordPress and its database are. It is the standard tool and is serialization-safe. | It replaces text. It does not move a site. |
| [wordmove-ng](https://github.com/tekgnosis-net/wordmove-ng) | You work on macOS or Linux, have WP-CLI on the target, and want push and pull over SSH. | It is Ruby and needs `rsync`. [wordmove](https://github.com/welaika/wordmove), which it succeeds, states full support for macOS and Linux only. |
| [WP Migrate](https://wordpress.org/plugins/wp-migrate-db/) | You want push and pull from the WordPress dashboard. | Push, pull and import are in the paid version. WordPress and the plugin must run on both ends. The free version does export and find-replace. |

Use wp-migrate-cli when those do not fit: for example, you work on Windows, or the host has no WP-CLI.

## Requirements

| Where | Needs |
|---|---|
| Your computer | Node.js 22 or newer. `ssh` for remote sites (Windows includes OpenSSH). `mysql` and `mysqldump` for local sites. |
| SSH host | A POSIX shell, GNU `tar`, GNU `find`, `mysql`, and a `mysqldump` that accepts `--no-tablespaces`. |

Newer MariaDB hosts may name the programs `mariadb` and `mariadb-dump`. In that case, set `mysql` and `mysqldump` in the [config file](#config-file).

## Quick start

The package is not published to npm. Clone it and run it with Node.js. It has no dependencies.

```bash
git clone https://github.com/malik7mb7/wp-migrate-cli.git
cd wp-migrate-cli
node bin/wp-migrate.js replace examples/sample.sql shop.sql --from-url http://localhost/shop --to-url https://shop.example
```

This runs offline on a made-up dump:

```text
Database: 2 tables, 5 rows.
Replaced: 5 matches. Serialized values rewritten with new lengths: 1.
Kept: 1 guid value (WordPress guids are never changed).
Warning: wp_options.option_value: looks serialized but does not parse; left as it was (1).
Written: shop.sql
```

The warning is intentional: the sample holds one broken value. To run the command again, add `--force`.

To get the `wp-migrate` command, run `npm link` in the cloned folder. The examples below use it. Without it, write `node bin/wp-migrate.js` instead.

## Usage

### Set up a site

1. Create a config file in your project folder:

   ```bash
   wp-migrate init
   ```

   ```text
   Wrote wp-migrate.json. Edit it to match your sites.
   ```

2. Edit `wp-migrate.json`.
3. Set up [passwords and SSH keys](#passwords-and-ssh-keys).
4. Test each site. This only reads:

   ```bash
   wp-migrate check live
   ```

   Example output from a made-up site:

   ```text
   ok    export program: mysqldump  Ver 10.19 (stand-in)
   ok    database server: 10.11.6-MariaDB
   ok    database tables: 2
   ok    wp-content: 1 file
   ```

   The made-up site uses a stand-in for the database programs, so the version lines are not those of a real server. For an SSH site, `check` also tests that the host has GNU `tar` and `find`.

### Move a site

Install WordPress at the destination first, with its own `wp-config.php` and the same table prefix. The tool refuses a destination database that holds no WordPress tables, so that a wrong `database` name does not wipe another database. For a new, empty database, add `--allow-empty-destination`.

Then run a dry run. It already checks that the destination server can read the dump:

```bash
wp-migrate migrate local live
```

Example output from a made-up site:

```text
Reading the database of "local"...
Database: 2 tables, 5 rows.
Replaced: 6 matches. Serialized values rewritten with new lengths: 1.
Kept: 1 guid value (WordPress guids are never changed).
Files: 3 files in wp-content.
Dry run: nothing on "live" was changed. Add --overwrite to apply.
```

Then apply it:

```bash
wp-migrate migrate local live --overwrite
```

Example output from a made-up site (the backup path is shortened):

```text
Reading the database of "local"...
Database: 2 tables, 5 rows.
Replaced: 6 matches. Serialized values rewritten with new lengths: 1.
Kept: 1 guid value (WordPress guids are never changed).
Files: 3 files in wp-content.
Copying the files of "local"...
Backing up "live"...
Backup verified: wp-migrate-backups/20261210-234455132-local-to-live/destination-backup
Importing the database into "live"...
Writing files to "live"...
The destination database now has the address https://shop.example
Done.
```

To pull a site to your computer, swap the names: `wp-migrate migrate live local`.

### Back up and restore

```bash
wp-migrate backup live
```

Example output from a made-up site (the backup path is shortened):

```text
Database: 2 tables.
Files: 3 in wp-content.
Backup verified: wp-migrate-backups/20261210-234456255-live
```

`restore` takes a backup folder and a site name. Without `--overwrite`, it only checks the backup:

```bash
wp-migrate restore wp-migrate-backups/20261210-234455132-local-to-live/destination-backup live
```

```text
The backup of "live" from 2026-12-10T23:44:55.431Z is intact: database and files.
Dry run: nothing was changed. Add --overwrite to restore.
```

With `--overwrite`, it first backs up the current state, then restores:

```bash
wp-migrate restore wp-migrate-backups/20261210-234455132-local-to-live/destination-backup live --overwrite
```

Example output from a made-up site (the backup path is shortened):

```text
The backup of "live" from 2026-12-10T23:44:55.431Z is intact: database and files.
Backing up the current state of "live"...
Backup verified: wp-migrate-backups/20261210-234455949-live-before-restore
Restored. Files and tables that were added after the backup are still there.
```

A backup can only be restored to the site name it was made from. It records the database name, address and folder the site had, and `restore` warns when the configuration now says something else.

If the current state cannot be backed up, because the site is too broken to be exported, `restore` stops and changes nothing. To restore anyway and lose the current state, add `--no-safety-backup --confirm live` (the site name):

```bash
wp-migrate restore wp-migrate-backups/20261210-234455132-local-to-live/destination-backup live --overwrite --no-safety-backup --confirm live
```

### Rewrite a dump file

`replace` works on a `.sql` or `.sql.gz` file and never connects anywhere. Give `--from-url` and `--to-url`, `--from-path` and `--to-path`, `--replace OLD=NEW`, or a mix of them.

If you make the dump yourself on Windows, do not use the PowerShell `>` redirect. Let `mysqldump` write the file:

```bash
mysqldump --result-file=dump.sql your_database
```

Export one database at a time. Dumps with `USE` or `CREATE DATABASE` statements are refused.

### Commands

| Command | What it does |
|---|---|
| `init` | Writes an example `wp-migrate.json`. It does not overwrite an existing one. |
| `check <site>` | Tests the programs, the database connection and the `wp-content` folder of a site. Read only. |
| `replace <in> <out>` | Rewrites a SQL dump, offline. |
| `backup <site>` | Makes a verified backup of the database and `wp-content`. |
| `migrate <from> <to>` | Dry run. Add `--overwrite` to apply. |
| `restore <backup> <site>` | Checks a backup. Add `--overwrite` to put it back. |

### Options

| Option | Commands | What it does |
|---|---|---|
| `--config FILE` | all that use sites, and `init` | Config file to use. Default: `wp-migrate.json` in the current folder. |
| `--overwrite` | `migrate`, `restore` | Allows the destination to change. |
| `--db-only`, `--files-only` | `backup`, `migrate`, `restore` | Works on one half only. |
| `--compat-collation` | `migrate` | Uses older collations that the destination server knows. |
| `--allow-prefix-mismatch` | `migrate` | Imports although the table prefixes differ. Set `$table_prefix` in the destination `wp-config.php` first. |
| `--allow-empty-destination` | `migrate` | Imports into a database that holds no WordPress tables. |
| `--no-safety-backup` | `restore` | Does not save the current state first. Needs `--confirm`. |
| `--confirm SITE` | `restore` | The site name again, to confirm `--no-safety-backup`. |
| `--include-guid` | `migrate`, `replace` | Also rewrites `wp_posts.guid`. Not recommended. |
| `--from-url`, `--to-url` | `replace` | Old and new address. |
| `--from-path`, `--to-path` | `replace` | Old and new folder. |
| `--replace OLD=NEW` | `replace` | Replaces any other text. Repeatable. |
| `--force` | `replace` | Overwrites an existing output file. |
| `-h`, `--help` | | Shows the help. |
| `-v`, `--version` | | Shows the version. |

## Config file

`wp-migrate.json` lists your sites. It never holds a password.

```json
{
  "backupDir": "wp-migrate-backups",
  "sites": {
    "local": {
      "path": "C:/xampp/htdocs/shop",
      "url": "http://localhost/shop",
      "database": "shop",
      "defaultsFile": "C:/Users/me/mysql-shop.cnf",
      "mysql": "C:/xampp/mysql/bin/mysql.exe",
      "mysqldump": "C:/xampp/mysql/bin/mysqldump.exe"
    },
    "live": {
      "ssh": "user@example.com",
      "port": 22,
      "path": "/home/user/public_html",
      "url": "https://example.com",
      "database": "user_wp"
    }
  }
}
```

| Key | Required | What it is |
|---|---|---|
| `backupDir` | no | Folder for backups, relative to the config file. Default: `wp-migrate-backups`. It must not be inside a local site folder. |
| `path` | yes | Absolute path of the WordPress folder. |
| `url` | yes | Address of the site. |
| `database` | yes | Database name. |
| `ssh` | for remote sites | `user@host`, or a host name from your SSH config. Leave it out for a site on your computer. |
| `port` | no | SSH port. |
| `sshCommand` | no | SSH program, as a path or a list of words. Default: `ssh`. |
| `defaultsFile` | no | Absolute path of a MySQL option file. For an SSH site, the path is on the host. |
| `mysql`, `mysqldump` | no | Program path, or a list of words. Default: `mysql` and `mysqldump`. A password option such as `-p` or `--password` is refused. |

Use forward slashes in Windows paths.

## Passwords and SSH keys

### Database

The tool never takes, stores or reads a database password. `mysql` and `mysqldump` read it themselves from a MySQL option file:

```ini
[client]
user=your_database_user
password="your-database-password"
```

- Name the file in `defaultsFile`. For an SSH site, the file is on the host.
- On Linux, macOS and the host, you can use `~/.my.cnf` instead. Run `chmod 600` on the file.
- On Windows, MySQL does not read `~/.my.cnf`. Use `defaultsFile`.
- If `~/.my.cnf` and `defaultsFile` set the same value, `~/.my.cnf` wins.
- For XAMPP `root` without a password, a file with `[client]` and `user=root` is enough. No password line is needed.
- The database server name or port, if needed, also goes in this file (`host=`, `port=`).

Do not put a password on a command line.

### SSH

Only SSH keys work. The tool runs `ssh` with `BatchMode=yes`, so `ssh` cannot ask you anything.

1. Connect once by hand, so that the host key is known: `ssh user@example.com`.
2. If your key has a passphrase, load it into `ssh-agent` with `ssh-add`. On Windows, the OpenSSH Authentication Agent service must be running.

## What happens to your sites

### Safety

- Without `--overwrite`, nothing on the destination changes. A dry run still reads both sites, and makes temporary dumps on your computer that it deletes.
- With `--overwrite`, the destination is backed up before anything is written to it.
- Before anything is written, the tool asks the destination server for the collations, character sets and storage engines it knows, and compares them with the dump. A MySQL 8 dump for MySQL 5.7, or a new MariaDB dump for an older MariaDB, is stopped here and not after the old tables were dropped. With `--compat-collation`, new collations are replaced by older ones that the server lists. Anything else it does not know stops the run.
- The database is imported first, then the files. If the import fails, the files were not touched.
- The source and the destination must not be the same site. Besides the configuration, the tool asks both machines for their name and real folder, so an alias, `user@host` against `host`, `/./`, a symbolic link or another letter case does not get past it.
- If you press Ctrl+C, the copies the run made and any unfinished backup are removed.
- The backup is verified: the dump is complete and has every table, the archive holds every listed file, and the SHA-256 of both backup files is recorded in a manifest.
- The source is only read.

### What is replaced

- The site address with `http://` or `https://`, as `//host`, JSON-escaped and URL-encoded.
- The folder path, in its slash styles.
- Both inside serialized data, including nested values and objects.
- Serialized data inside a JSON string. The new lengths count the bytes after the JSON escapes are removed, and the JSON keeps its style (`\/` and `\u00e9` escapes or not). If the JSON uses escapes the tool cannot write back exactly, or the escaped serialized data sits in text that is not JSON, the value is left and reported.

The scheme and host of an address, and the drive letter of a Windows folder, match in any letter case. The rest of the address or folder is case-sensitive. URL-encoded addresses match with `%3A` or `%3a`. Longer names are not touched: replacing `old.test` leaves `old.test.au` alone. Only ASCII letters, digits, `-` and `_` make a name longer, so an Arabic comma, a full stop like `。` or Arabic letters right after an address do not stop it from being replaced. A host name without `//`, such as in an email address, is not changed. `guid` values are kept. Values that cannot be rewritten safely are left and reported.

### What is copied

The database, and `wp-content` only. Files are copied over existing files, and nothing is deleted. WordPress core, `wp-config.php` and the root `.htaccess` are not touched.

These are not copied or restored:

- Caches and backup folders directly in `wp-content`: `cache`, `upgrade`, `upgrade-temp-backup`, `updraft`, `ai1wm-backups`, `backup`, `backups`, `backupbuddy_backups`, `wpo-cache`.
- Files: `.log` files, `.env` and `.env.*` files, `wp-config.php` and its copies such as `wp-config.php.bak`. A folder called `archive.log`, or a plugin file called `wp-config-file-editor.php`, is copied.
- `.git` folders.
- Stray `.sql`, `.sql.gz` and `.sql.zip` files in `wp-content` itself or in `uploads`.
- `object-cache.php`, `advanced-cache.php` and `db.php` directly in `wp-content`.

The file archives saved on your computer do not hold these either.

Files sent from Linux or macOS keep their permission bits, so a `0600` file stays private on the host. Files sent from Windows are stored as `0644`. The host's `umask` can still remove bits when the files are written.

## Limits

- No multisite.
- No table prefix renaming.
- **Not atomic.** The site can be half updated while a run is writing, and there is no maintenance mode. If writing fails, run the `restore` command that the tool prints.
- **`migrate` replaces every table of the destination database.** Orders, comments, form entries and users that were created on the destination after the source was last copied are lost, and the verified backup is the only way to get them back. Pick the direction with care, and do not migrate onto a live shop that is taking orders.
- Files that exist only on the destination stay. Tables that exist only on the destination stay after a restore.
- Stored procedures, functions and scheduled database events are not copied or backed up.
- Base64-encoded or compressed data inside the database is not rewritten.
- Array keys that hold the old value are reported, not rewritten.
- When you move a site from Windows to Linux, backslashes after the old folder become forward slashes only as far as the next space or unusual character. A backslash followed by `n`, `r`, `t`, `f`, `v`, `b`, `u` and four hex digits, or `x` and two hex digits could be a line break or another escape, so the tool leaves it and the rest of that path as they are, and reports the table and column. Check stored paths with spaces after the move.
- A serialized string in PHP's escaped `S:` form is left as it was and reported. PHP itself never writes it.
- Empty folders are not copied.
- A file that changes on the host while it is being archived stops the run. Run it again.
- A database on Windows may change the letter case of table names (MySQL `lower_case_table_names`). This can break plugins with capitals in their table names after a move back to Linux.
- Filenames that Windows cannot store stop a pull to Windows.
- Backup folders hold personal data and password hashes from the site. Keep them private and delete old ones yourself. On Windows, the tool does not restrict file permissions.
- If the program is stopped hard, for example by a power cut or by killing the process, temporary copies of the source can stay in the backup folder. Delete them.

## Development

```bash
npm test
```

Tests never connect anywhere. CI runs them on Ubuntu, Windows and macOS with Node.js 22 and 24. The SSH tests use a stand-in program. Tests that need a POSIX shell with GNU `tar` are skipped where there is none. One test compares results with PHP and is skipped without PHP.

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start, and see [CHANGELOG.md](CHANGELOG.md) for what changed. For security problems, follow [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
