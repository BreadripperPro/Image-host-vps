# Image Host

Install and operate the image host on a **Debian 13 VPS** behind Cloudflare.
The installer configures Node.js, local MariaDB, Nginx, PHP-FPM, phpMyAdmin and
automatic startup. Use the security-maintained Node.js package from Debian 13
(20.19.0 or newer), or a supported upstream LTS release. Keep the operating
system and Node.js security patches current; Debian backports security fixes.

## Choose your path

- **New VPS:** follow [Fresh installation](#fresh-installation).
- **Existing installation:** go to [Update an existing VPS](#update-an-existing-vps).
- **Configure settings or backups:** see [Operate and configure](#operate-and-configure).

Do not run the fresh installer to update an existing installation.

## Contents

- [Fresh installation](#fresh-installation)
- [Upload and manage images](#upload-and-manage-images)
- [Optional private code generator](#optional-private-code-generator)
- [Operate and configure](#operate-and-configure)
- [Automatic data backups](#automatic-data-backups)
- [Update an existing VPS](#update-an-existing-vps)

## Fresh installation

The commands below use `images.example.com`, a root SSH account, and the ports in the
table. Replace them with the values from your Cloudflare routing rules.

| Service | Port | Purpose |
| --- | --- | --- |
| SSH | Public `23003` → internal `22` | SSH and SFTP |
| Nginx HTTP | `23004` | Cloudflare HTTP origin |
| Nginx HTTPS | `23005` | Cloudflare HTTPS origin |
| Node app | `3000` | Local app traffic from Nginx |
| MariaDB | `3306` | Local database traffic |

### 1. Upload the project

Connect as root:

```bash
ssh -p 23003 root@your-vps.example.com
mkdir -p /opt/imagehost
```

Using SFTP on the same SSH port, upload these files and directories into
`/opt/imagehost`:

- `index.js`, `package.json`, `package-lock.json`, `config.example.json`
- `src/`, `public/`, `scripts/`, `deploy/`

Do not upload `config.json`, `.session-secret`, `node_modules/` or `.npm/` from
your computer. The installer creates the configuration and installs dependencies.

### 2. Run the installer

```bash
cd /opt/imagehost
bash deploy/install.sh https://images.example.com 3000 23004 23005
```

The arguments are the public domain, internal Node port, Nginx HTTP port and
Nginx HTTPS port, in that order. Keep Cloudflare routing pointed at the matching
Nginx ports. If the VPS firewall is enabled, allow TCP ports `23004` and `23005`.

The installer creates database `imagehost` with a generated password, enables
phpMyAdmin, and starts the app. HTTP is immediately available on `23004`;
HTTPS on `23005` requires the certificate setup below.

Check the local HTTP service:

```bash
curl -fsS -H 'Host: images.example.com' http://127.0.0.1:23004/api/health
```

Expected response: `{"ok":true}`.

### 3. Configure HTTPS

For Cloudflare to connect to your VPS using HTTPS:

1. In Cloudflare, open your domain's **SSL/TLS → Origin Server** settings and
   create an Origin CA certificate covering `images.example.com`.
2. Save the full certificate PEM on the VPS as
   `/etc/ssl/certs/imagehost-origin.pem`.
3. Save the matching private key PEM as
   `/etc/ssl/private/imagehost-origin.key`. Keep this key private.

You can upload the two files using SFTP as root. Set ownership and permissions:

```bash
chown root:root /etc/ssl/certs/imagehost-origin.pem /etc/ssl/private/imagehost-origin.key
chmod 644 /etc/ssl/certs/imagehost-origin.pem
chmod 600 /etc/ssl/private/imagehost-origin.key
```

Set their paths in the generated configuration. This command preserves all other
settings, including the database password:

```bash
cd /opt/imagehost
node <<'NODE'
const fs = require('fs');
const file = 'config.json';
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
config.nginx.sslCertificate = '/etc/ssl/certs/imagehost-origin.pem';
config.nginx.sslCertificateKey = '/etc/ssl/private/imagehost-origin.key';
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
NODE
```

Generate and apply the Nginx configuration. This block stops on errors and
restores the previous site if Nginx validation fails:

```bash
cd /opt/imagehost
(
  set -e
  node scripts/nginx-config.js > /root/imagehost-nginx.candidate
  cp -a /etc/nginx/sites-available/imagehost /root/imagehost-nginx.backup
  install -m 644 /root/imagehost-nginx.candidate /etc/nginx/sites-available/imagehost
  if ! nginx -t; then
    cp -a /root/imagehost-nginx.backup /etc/nginx/sites-available/imagehost
    exit 1
  fi
  systemctl reload nginx
)
```

In Cloudflare, use **Full (strict)** and ensure your HTTPS origin rule targets
port **23005**. HTTP origin traffic uses **23004**. Retain `images.example.com` as the
origin Host header and TLS server name. Keep the public domain proxied through
Cloudflare.

Leave `domain` in `config.json` as `https://images.example.com`, without a forwarded
port. Cloudflare provides browser-facing HTTPS; the Origin CA certificate is
for the Cloudflare-to-VPS connection. This setup does not require Certbot.

Verify public access:

```bash
curl -fsS https://images.example.com/api/health
```

Expected response: `{"ok":true}`.

## Upload and manage images

### Generate an upload code

Generate a single-use upload code over SSH:

```bash
cd /opt/imagehost
node scripts/admin.js code
```

Open **https://images.example.com/**, enter the code, and upload an image.

### Generate a management code

```bash
cd /opt/imagehost
node scripts/admin.js manage
```

Open **https://images.example.com/manage** and enter the code. Management codes expire
after 20 minutes by default. Issuing a new management code invalidates the
previous management session. Signing out revokes that login on the server as
well as clearing the browser cookie. Sessions are bound to the specific code,
not just its database ID. After updating from an older session format, sign in
again with a fresh code. Use the configured public origin for management:
browser writes from other origins are refused.

### Open phpMyAdmin and recover management access

After management login, click **Open phpMyAdmin** and enter:

- **Username:** `imagehost`
- **Password:** `database.password` from `/opt/imagehost/config.json`, read
  privately over root SSH/SFTP.

phpMyAdmin shares the Nginx ports above and requires an active management
session as well as its database login. It needs no additional public port.
If the `tokens` table is deleted during an import, phpMyAdmin remains available
using its own database login; `/manage` shows a recovery button. Restore the
application tables and refresh the page to return to normal management login.
The app does not recreate tables on these requests, so it will not interrupt
your import. If only `images` is missing, the phpMyAdmin button stays available
after management login even though the gallery cannot load.

## Optional private code generator

The separate `codegen-cf/` project provides a private generator at
`https://codes.example.com`, protected by Cloudflare Access. It requests ordinary
upload/management codes from this VPS; SSH commands still work as before.

After installing the VPS app, generate a separate API credential over root SSH:

```bash
openssl rand -hex 32
```

Keep the output private. Add this top-level `codeGenerator` object to
`/opt/imagehost/config.json`, preserving the existing database, domain and port
settings:

```json
"codeGenerator": {
  "enabled": true,
  "url": "https://codes.example.com",
  "sharedSecret": "PASTE_THE_GENERATED_HEX_SECRET_HERE"
}
```

Use exactly the same value for the Worker's `CODEGEN_SHARED_SECRET` secret.
Follow `codegen-cf/README.md` for the Worker deployment and Access setup. No
database password is given to the Worker or browser, and no additional VPS
ports are needed. Keep `host` as `127.0.0.1` and `trustProxy` as `true`; Node
must stay private behind the supplied Nginx proxy. Use Full (strict) and the
HTTPS origin port for Cloudflare-to-VPS requests. Code issuance refuses plain
HTTP origin connections. Keep public image routes outside Access; protect the generator
hostname rather than the whole image-hosting domain.

```bash
systemctl restart imagehost
```

Startup adds a small `code_requests` table used to prevent duplicate requests
from replacing a code twice. Existing images and tokens remain intact. The
upload and management pages show **Open code generator** when enabled.
New management codes invalidate older management sessions, just like the SSH
command. Requests are rate limited and codes are never cached. If a generation
response is lost, generate a fresh code explicitly; a repeated request ID is
rejected rather than stored/replayed in plaintext.

To disable remote generation, set `enabled` to `false` and restart the app.
To rotate its credential, replace it on both the VPS and Worker; do not reuse
your database password or `.session-secret`.

## Operate and configure

The app, MariaDB, Nginx and PHP-FPM start automatically after reboot. Check
service status and recent logs with:

```bash
systemctl status imagehost --no-pager
journalctl -u imagehost -n 50 --no-pager
```

### Change application settings

Settings are in `/opt/imagehost/config.json`. Restart the app after changing
them with `systemctl restart imagehost`. If you change Nginx ports, certificate
paths or the backup upload limit, regenerate and apply Nginx as described in
[Configure HTTPS](#3-configure-https), and update the matching Cloudflare rules.

Anonymous code checks and uploads share a per-IP request limit, defaulting to 60
requests per 15 minutes. Management login defaults to 10 attempts per IP in the
same window. Adjust these values with the root-level `rateLimits` object:
Merge this snippet into the existing `config.json`; keep the rest of the file
and its valid JSON commas intact.

```json
"rateLimits": {
  "windowMinutes": 15,
  "uploadRequestsPerWindow": 60,
  "managementLoginRequestsPerWindow": 10
}
```

The upload count includes validation requests and uploads. Restart `imagehost`
after changing rate limits.

## Automatic data backups

The app creates a ZIP backup each day. By default it runs at **03:00 server
local time**, keeps the latest **10** ZIP files and writes them to
`/opt/imagehost/backups/`. A missed backup is created when the app starts after
the scheduled time. Each ZIP contains `database.sql`, an `images/` folder and
the `config.json` that was active when the backup ran. The database dump is SQL
text; the ZIP and its folder are private to the `imagehost` service account.

Edit the root-level `backup` object in `/opt/imagehost/config.json` to change
these settings. This is a snippet to merge into the existing file, not a
replacement for the full configuration:

```json
"backup": {
  "enabled": true,
  "directory": "backups",
  "retentionCount": 10,
  "dailyAt": "03:00",
  "maxUploadSizeMb": 1024,
  "maxRestoreEntrySizeMb": 2048,
  "maxRestoreTotalSizeMb": 4096
}
```

Restart the service after changing backup settings. Uploaded ZIPs default to
1024 MB. If you change `maxUploadSizeMb` on an existing VPS, also apply the new
limit to Nginx with
`bash /root/imagehost-update/deploy/update.sh --refresh-nginx`.
Restore extraction defaults to 2048 MB per ZIP member and 4096 MB total. The
`maxRestoreEntrySizeMb` and `maxRestoreTotalSizeMb` values are checked while
extracting, before the database import begins.

`directory` can be relative to `/opt/imagehost` or an absolute path. If you
change it, create the folder, give it to `imagehost:imagehost`, and add that
path to `ReadWritePaths` in `/etc/systemd/system/imagehost.service`; systemd
restricts where the app can write. Keep the output folder separate from
`uploadsDir` and outside `public`. To disable scheduled backups, set `enabled`
to `false`. The `zip` and `unzip` programs are installed by a fresh install. On
an existing VPS, install them once as root with `apt-get update && apt-get install -y zip unzip`.

To restore a ZIP manually over SSH, stop the app first so it cannot write to the
database or images during recovery:

```bash
cd /opt/imagehost
systemctl stop imagehost
node scripts/backup.js restore /opt/imagehost/backups/imagehost-data-BACKUP_NAME.zip
systemctl start imagehost
```

Restore imports SQL into the configured database and replaces the stored images.
Use only trusted archives: they contain credentials and executable SQL. Keep a
separate known-good backup first. SQL import, image replacement and configuration
writes are not a single transaction; a failed restore can require manual recovery.
The web manager rechecks authorization just before import, so use a fresh login
for large restores and reload any other open manager tabs afterward.

Config restoration keeps the installation's entire `database` and `codeGenerator`
sections, `host`, `port`, `trustProxy`, `phpMyAdminEnabled`, `backup.directory`,
and Nginx `httpPort` and `httpsPort`. Other settings, such as the public domain,
backup schedule and retention, come from the archive. Restart the service
afterward to apply restored settings. In the management page, **Restore saved
config.json too** applies to both server and uploaded ZIPs; the success message
includes the restart command.
To keep current settings, uncheck it or use
`node scripts/backup.js restore /path/to/backup.zip --keep-config`.

Older ZIP backups remain supported: config files without newer backup,
rate-limit, or generator settings use the current defaults, and database schema
setup adds missing application columns/tables after a web restore or on service
startup after a command restore. ZIPs containing `database.sql` and `images/`
without `config.json` restore data and keep current settings.

Saved settings are validated before importing SQL. SQL is imported into your
currently configured database. Config recovery requires the same resolved
`uploadsDir` as the current install. For a move to another image directory, use
`--keep-config` and recover settings/paths manually with the service stopped.
For an extra ZIP, use **Create backup** in the management page, or stop the
service and run these commands over SSH:

```bash
cd /opt/imagehost
systemctl stop imagehost
node scripts/backup.js create
systemctl start imagehost
```

If the restored domain, certificate paths or upload limits differ from the
current deployment, review and reapply the matching Nginx configuration.
Restoring app settings does not change system files.

For existing installs, run the updated `deploy/update.sh` once to grant config
recovery access. It sets `config.json` to `root:imagehost` mode `0660` and adds
a systemd drop-in granting write access only to that file, preserving custom
service settings. The application directory remains writable only by root.
If permissions are missing, restore fails before SQL import; data-only recovery
is still available by disabling config restoration.

You can also unpack a ZIP manually. It contains `database.sql`, `config.json`
and `images/`; import `database.sql` into the database named in the current
config, copy the image files into the configured `uploadsDir`, and copy
`config.json` into place only if you intentionally want to roll settings back.
When copying config manually, keep your current database and port settings.
Keep the service stopped until all three are in place.

Backups created from the management page, foreground console or daily scheduler
briefly pause API
and image requests while existing work finishes and image files, SQL and config
are copied into a private snapshot. Requests resume before ZIP compression.
This keeps application uploads and deletions from splitting the snapshot.
Avoid independent database changes through phpMyAdmin or SSH during a backup.
The SSH commands `node scripts/backup.js create` and `node scripts/admin.js backup`
run in separate processes: stop the service first to keep the database and files
consistent.

## Update an existing VPS

Upload a complete new release, then run one command. You do not need a fresh
installation. The updater keeps your saved ports, domain, database credentials,
generator secret, `.session-secret`, uploaded images and database records.

### 1. Upload the new version

Connect as root over SSH on port `23003`. Create an empty upload directory:

```bash
install -d -m 700 /root/imagehost-update
```

Using SFTP, upload the **contents of the new `imghost-vps` folder** there:
`index.js`, `package.json`, `package-lock.json`, `config.example.json`,
`README.md`, `src/`, `public/`, `scripts/` and `deploy/`.

Use an empty directory for each uploaded release so files removed from a new
version do not linger. You may choose a different directory; use its path in
the command below. Keep it outside `/opt/imagehost` and the backup directory.
There is no need to upload `node_modules/`, `config.json`, `.session-secret`
or `uploads/`; the updater ignores those copies if present.

### 2. Run the update

```bash
bash /root/imagehost-update/deploy/update.sh
```

This prepares dependencies and validates the new JavaScript and your existing
configuration while the current app is still running. It then backs up the old
code and dependencies, installs the new files, refreshes an unchanged bundled
systemd unit, restarts `imagehost`, and checks `/api/health` locally using your configured
app port. Expect a short interruption during the restart. Internet access to
the npm registry is needed to prepare dependencies. Package lifecycle scripts
are disabled during installation.

If startup or the health check fails, the updater restores the previous code,
dependencies and systemd unit automatically. A preparation failure leaves the
running application untouched. Only one update can run at a time.

Custom systemd units and drop-ins are preserved. If you edited the main unit,
the updater prints a notice and leaves the new template in
`/opt/imagehost/deploy/imagehost.service` for you to compare when needed.

The active Nginx site is normally left as configured. To also regenerate it
from the saved domain, ports, upload limit and certificate paths in
`config.json`, use this **instead**:

```bash
bash /root/imagehost-update/deploy/update.sh --refresh-nginx
```

That option replaces manual edits to `/etc/nginx/sites-available/imagehost`,
backs up the previous site, runs `nginx -t`, and reloads Nginx on success. A
failed check restores the previous configuration and application.

Saved application settings are not overwritten or automatically merged with
`config.example.json`. Add any newly required feature settings to your existing
`config.json` as described in that release's instructions.

Before updating, provision any custom data backup directory yourself. It must
already exist, have no symlink parents and be writable by `imagehost` under
the systemd policy. The updater manages permissions only for the default data
backup directory. Keep uploads and backups separate from one another, public
assets, application code and updater backups. Do not edit settings or perform
a restore during an update.

Do not update during a phpMyAdmin import: normal application startup adds
missing application tables. The updater does not reset/import the database or
replace uploaded files. Keep a separate database-and-uploads backup before any
schema-changing release; the code backup below is not a data backup.

### 3. Backups and rollback

The updater prints a private backup path under `/opt/imagehost-backups/` and
keeps it after success. To go back to a selected version, substitute the printed
directory name:

```bash
bash /root/imagehost-update/deploy/update.sh --rollback /opt/imagehost-backups/BACKUP_NAME
```

Rollback also keeps a backup of the current version and checks startup. It
preserves today's configuration, session secret, uploads and database; it does
not undo database migrations or restore deleted images. Backups contain code,
dependencies and any service/Nginx configuration changed by that update.
Retain the backups you need and remove obsolete backup directories manually
when you need disk space. A full backup is prepared before the app stops, so
allow room for the new release/dependencies and a copy of the old version.

If automatic recovery itself fails, the command reports the retained backup
path. Check the cause before retrying:

```bash
systemctl status imagehost --no-pager
journalctl -u imagehost -n 50 --no-pager
```

### 4. Update the Cloudflare generator

The VPS updater handles `imghost-vps` only. To publish changes from `codegen-cf`,
use GitHub's website to upload or edit the new Worker project files in the
connected repository, then commit them to its production branch. Cloudflare
automatically builds and deploys the update. Check its progress under
**Cloudflare dashboard → Workers & Pages → imagehost-codegen →
Deployments**.

Keep secrets out of GitHub. The existing Access policy and runtime
`CODEGEN_SHARED_SECRET` remain configured in Cloudflare; keep non-secret Worker
settings, including the domain and optional email restriction, in
`wrangler.jsonc` so later builds use the intended values. No local Node.js, npm
or Wrangler commands are needed. See the [GitHub and Cloudflare dashboard
guide](../codegen-cf/README.md) for first deployment, the file upload list,
build settings and verification.
