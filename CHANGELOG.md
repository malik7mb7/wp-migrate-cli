# Changelog

All notable changes to wp-migrate-cli are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- `replace`: rewrite URLs and folders in a `.sql` or `.sql.gz` dump, including PHP serialized data.
- `migrate`: copy the database and `wp-content` between local and SSH sites; dry run unless `--overwrite`.
- `backup` and `restore` with verified backups.
- `init` and `check`.
- Before `migrate` writes anything, the destination server is asked which collations, character sets and storage engines it knows, and the dump is compared with them. `--compat-collation` swaps new collations for older ones the server lists.
- `migrate --allow-empty-destination`: a destination database without WordPress tables is refused unless this is given.
- `restore --no-safety-backup --confirm SITE`: restore when the current state cannot be backed up.
- Backups record the database, address and folder of the site, and `restore` warns when they changed.
- Same-site check by asking both machines for their name and real folder.
- Ctrl+C removes the copies a run made and any unfinished backup.
- `migrate` imports the database before it writes the files.
- Addresses and folders next to non-ASCII text (an Arabic comma, `。`, Arabic letters) are replaced. Scheme, host, `%3a%2f` and a Windows drive letter match in any letter case.
- File rules (`*.log`, `.env`, `wp-config.php`) apply to files only, and are the same on this computer and on a host. `wp-config-file-editor.php` and a folder called `x.log` are copied.
- A password option (`-p`, `--password`) in the `mysql` or `mysqldump` setting is refused.
- A backslash after a Windows folder that may be an escape such as `\n` is left as it is, and reported with its table and column.
- A PHP serialized string in the escaped `S:` form is reported and left as it was.
- `replace` refuses an output that is the input under another spelling (letter case on Windows and macOS, links).
- A failing archive from a host reports the real cause, not only the exit code of `tar`.
- A restore removes MariaDB's sandbox line from the backup before the server reads it.
- Serialized data inside a JSON string (`s:27:\"http:\/\/...\"`) gets new lengths that count the unescaped bytes, and the JSON keeps its escaping style. JSON that cannot be written back exactly, and escaped serialized data in other text, is left as it was and reported.
- Files sent from Linux or macOS keep their permission bits; files sent from Windows are stored as `0644`.
- The README says that the project is not affiliated with WP Migrate, WP Engine or WordPress.
- CI runs on macOS as well.
