# Private code generator

This Cloudflare Worker serves **https://codes.example.com**. After signing in
through Cloudflare Access, use it to generate one-time upload or management
codes for the image host.

The VPS creates the existing `XXXX-XXXX` codes and stores only their hashes in
MariaDB. The Worker calls the VPS API using a shared secret. It has no database
credentials, filesystem access, or SSH access. Codes are API-generated; this
does not use time-based authenticator codes.

Deploy and update the Worker using GitHub's website and the Cloudflare
dashboard. You do not need to install Node.js locally or run Wrangler commands.

## Set up the Worker

Complete these steps in order. The VPS API must be deployed before the Worker
can generate codes.

### 1. Enable code generation on the VPS

Deploy the updated `imghost-vps` application first. Keep your current
`config.json`, uploads, and session secret. Over root SSH, create a shared
credential:

```bash
openssl rand -hex 32
```

Keep the output private. Add this object to `/opt/imagehost/config.json`, using
the generated value for `sharedSecret` and preserving the rest of the file:

```json
"codeGenerator": {
  "enabled": true,
  "url": "https://codes.example.com",
  "sharedSecret": "PASTE_THE_GENERATED_HEX_SECRET_HERE"
}
```

Then restart the service:

```bash
systemctl restart imagehost
```

Startup creates the `code_requests` table, which prevents duplicate requests.
Existing images, files, expiry settings, and SSH code commands remain in use.
No extra VPS port is needed. Keep Node on loopback behind your existing Nginx,
HTTPS, and Cloudflare origin-port setup.

Use Cloudflare **Full (strict)** and route `images.example.com` to an HTTPS origin port
such as `23005`. The Worker sends its credential and receives codes through
that origin connection, so do not use Flexible/HTTP origin routing for this
API.

The Worker calls `https://images.example.com/api/admin/codes` on public HTTPS port 443.
Your existing Cloudflare Origin Rule should select the VPS origin port. Keep
that port override in the rule; do not add `:23005` to the public hostname in
the Worker. Nginx forwards the request to Node's private port, such as `3000`.

The API is protected by the shared secret, including when the VPS is reached
directly. Do not put it behind an interactive Access login: the Worker uses its
machine credential, not your browser's Access cookie. Keep public upload and
image URLs outside Access.

### 2. Upload the Worker project to GitHub

On GitHub, create a **private repository**, such as `imagehost-codegen`.
Use **Add file → Upload files** to upload these items from `codegen-cf`, then
commit them to the production branch, usually `main`:

- `src/` and `test/`
- `package.json` and `package-lock.json`
- `wrangler.jsonc`, `.gitignore`, and `README.md`

Uploading only those items puts the Worker project at the repository root. If
you keep both projects in one repository, leave these files under `codegen-cf/`
and select that folder as the Worker root in the next step.

Do not upload `node_modules/`, `.npm/`, `.wrangler/`, `.dev.vars*`, `.env*`,
the VPS `config.json`, `.session-secret`, uploaded images, or credentials.
GitHub's browser upload does not apply `.gitignore` automatically, so select
only the listed project files.

The supplied `wrangler.jsonc` sets the Worker name to
`imagehost-codegen`, attaches `codes.example.com`, and disables
`workers.dev` and version-preview URLs. `ALLOWED_EMAILS` is empty by default, so
the Cloudflare Access policy controls who can use the Worker. To add another
restriction, set `vars.ALLOWED_EMAILS` to comma-separated exact email addresses
in `wrangler.jsonc`. This setting is not secret. Never put
`CODEGEN_SHARED_SECRET` in the repository.

### 3. Connect GitHub and deploy from Cloudflare

In the Cloudflare account that contains the `images.example.com` zone, go to
**Workers & Pages → Create application → Connect GitHub**. Authorize the private
repository and choose a **Worker** deployment. If the Worker already exists,
connect its repository under **Settings → Builds** instead of creating another
Worker.

Use these build settings:

| Setting | Value |
| --- | --- |
| Worker name | `imagehost-codegen` (must match `wrangler.jsonc`) |
| Production branch | Your release branch, usually `main` |
| Root directory | Repository root for a Worker-only repository; `codegen-cf` if both projects are in the repository |
| Build command | `npm run check && npm test` |
| Deploy command | `npm run deploy` |

Use Node.js **22.19.0 or newer**, with the latest security patches for your
supported LTS release. If needed, set the build variable `NODE_VERSION` to `24`.
Keep development dependencies enabled because Wrangler is required by the deploy
command. Do not set `NODE_ENV=production` for this build.

Save and deploy. Cloudflare runs the commands and installs dependencies. In
**Settings → Builds**, disable non-production or preview branch builds. This is
separate from the preview URL setting in `wrangler.jsonc`; this Worker only
needs production builds.

### 4. Add the runtime secret and verify the domain

In **Workers & Pages → imagehost-codegen → Settings → Variables and
Secrets**, add:

| Field | Value |
| --- | --- |
| Type | **Secret** |
| Name | `CODEGEN_SHARED_SECRET` |
| Value | The exact hex value used for `codeGenerator.sharedSecret` on the VPS |

Save and deploy the setting if prompted. This must be a **runtime secret**;
build variables and build secrets are not available to the running Worker.

Under **Settings → Domains & Routes**, verify that the deployment attached
`codes.example.com`. If a DNS conflict appears, resolve the conflict for that
hostname and retry. Keep VPS origin-port rules scoped to `images.example.com`, not the
Worker hostname. Confirm that `workers.dev` and preview URLs are disabled.

Cloudflare provides HTTPS for `codes.example.com`; it needs no additional VPS
port, listener, or certificate. The Worker reaches the VPS through its existing
Full (strict) HTTPS setup.

### 5. Protect the Worker with Access and test it

Enable Cloudflare Access for `imagehost-codegen` with **All traffic** and
your intended account or email policy. If Access is already enabled
automatically, verify that it covers the whole `codes.example.com` hostname and
every path, including `/api/codes`.

Do not use an Everyone/Bypass policy. Every Worker route requires an
authenticated human identity from Cloudflare's `ctx.access.getIdentity()`.
Missing identity or email fails closed with HTTP 403; caller-supplied
`Cf-Access-*` headers cannot substitute for platform identity. No custom
password flow or separate TEAM_DOMAIN/AUD setup is needed.

Open **https://codes.example.com**, sign in through Access, and test both code
buttons and Copy. Confirm each code works on its matching image-host page. In
an incognito window, confirm Access requires sign-in before the generator is
shown. When enabled on the VPS, the upload and management pages link to this
generator.

Use the real custom domain for testing. The dashboard preview hostname is not
supported; the Worker accepts only `codes.example.com`.

## Use the generator

- Upload codes work for one upload and follow the VPS `uploadTokenTtlHours`
  setting.
- Management codes work for one login and follow `managementTokenTtlMinutes`.
- A new code replaces the previous code of the same type. A new management
  code also ends the previous management session.
- Each action is a POST with a unique request ID and is never automatically
  retried. **Retry request** reuses the same ID after a connection failure. If
  the VPS issued a code but its response was lost, the duplicate request is
  refused; choose **Generate** again for a fresh code. Plaintext codes are not
  stored for redisplay.
- Rate-limit messages come from the VPS. Wait before trying again. Avoid
  generating another management code while using the current manager session.
- Browser responses are not cached, saved to local storage, or logged by this
  application. Copying a code puts it on your clipboard; keep it private.

SSH generation remains available:

```bash
cd /opt/imagehost
node scripts/admin.js code
node scripts/admin.js manage
```

## Update the Worker

For future releases:

1. Edit the connected repository on GitHub.
2. Replace changed files in the same directory; delete tracked files removed
   from the release.
3. Commit to the configured production branch.
4. In Cloudflare, wait for the Worker's build checks and deployment to succeed.
5. Refresh `https://codes.example.com` and test code generation.

Commits to the production branch trigger deployment automatically. Keep the
same Worker name and `wrangler.jsonc`; routine code updates do not require
re-entering the runtime secret or rebuilding the Access policy. Make changes in
GitHub so the next deployment uses them.

Update the VPS separately with
[`imghost-vps/deploy/update.sh`](../imghost-vps/README.md#update-an-existing-vps).
You only need that SSH update when the `imghost-vps` application changes.

## Troubleshooting

### Access or page errors

- **HTTP 403:** Access did not authenticate the request, the optional email
  restriction denied it, or the request came from an unexpected origin. Check
  the Access policy and `ALLOWED_EMAILS`.
- **HTTP 503 before the page loads:** `CODEGEN_SHARED_SECRET` is missing or
  malformed. It must contain 64–128 hexadecimal characters.
- **Preview URL does not work:** use `https://codes.example.com`; preview
  hostnames are intentionally unsupported.
- **Sign-in appears on the VPS API:** remove interactive Access protection from
  `images.example.com/api/admin/codes`. The Worker authenticates there with its shared
  secret, not a browser cookie.

### Code generation or VPS connection errors

- **The image host cannot be reached:** check the public health endpoint,
  Cloudflare origin-port rule, Nginx, and `journalctl -u imagehost`. The Worker
  rejects redirects and sends no credential to a redirected URL. Ensure
  `/api/admin/codes` reaches Node over HTTPS.
- **Every request immediately says the image host cannot be reached:** an older
  Worker release used `redirect: 'error'`, which the Workers runtime rejects
  before calling the VPS. Update `src/index.js` from GitHub and wait for
  deployment; the current version uses `redirect: 'manual'` and refuses
  redirects without following them.
- **The VPS reports an HTTP origin connection:** keep Node on `127.0.0.1`, set
  `trustProxy` to `true`, use Cloudflare **Full (strict)**, and point the HTTPS
  Origin Rule to Nginx's HTTPS port (`23005` in this guide). Browser-facing
  HTTPS alone does not secure the Cloudflare-to-VPS connection.
- **The VPS rejects the generator credential:** the app returned `401` with
  `unauthorized`. Match the Worker's runtime `CODEGEN_SHARED_SECRET` to
  `codeGenerator.sharedSecret` on the VPS, then restart `imagehost`. Deploy
  changed Worker secrets when prompted. Neither value is the database password.
- **The request is blocked:** an upstream `401` or `403` was not a recognized
  app authentication error. Check Cloudflare Access, WAF, and API routing. Keep
  Access on `codes.example.com`; the machine-to-machine API on `images.example.com` must
  not require browser sign-in. Do not disable protection for the whole site.
- **The API reports a redirect:** check for an Access login or HTTP, HTTPS, or
  path redirect on `images.example.com/api/admin/codes`. The API must respond directly;
  the Worker will not forward its credential to a redirect target.

Older Worker versions may report every upstream `401` or `403` as a credential
rejection, including the app's `https_required` response. To check which layer
responded without using a secret or issuing a code, run:

```bash
curl -i --max-time 15 https://images.example.com/api/admin/codes \
  -H 'Content-Type: application/json' --data '{}'
```

`403` with `"error":"https_required"` indicates HTTP origin routing. `401`
with `"error":"unauthorized"` is expected for this credential-free probe and
confirms the request reached the app's authentication gate. HTML, an Access
login, or a redirect means another layer responded. Update the Worker source
and tests to get the more specific diagnostics.

These read-only checks do not issue or consume a code:

```bash
curl -i --max-time 15 https://images.example.com/api/health
curl -i --max-time 15 https://images.example.com/api/admin/codes
```

Expect `200` with `{"ok":true}` from health and `405` with `Allow: POST` from
the second URL. A `301` or `302` needs investigation; a Cloudflare `52x`
indicates an origin connection or TLS problem. Keep the Origin Rule pointed at
Nginx's HTTPS port. During a database import, missing app authentication tables
make code generation unavailable; the Worker does not recreate tables during
requests.

## Disable or rotate the VPS credential

To disable remote generation, set `codeGenerator.enabled` to `false` in the VPS
configuration and restart `imagehost`. To rotate the credential, generate a
new value and update both the VPS setting and the Worker's runtime Secret. SSH
generation continues to work when remote generation is disabled.

## Verification limits and references

Tests mock Cloudflare's trusted Access context and the origin response. They do
not deploy to Cloudflare, access your database, or verify your live Access
policy or port rules. Complete the browser checks above after deployment.

Official references: [dashboard Git deployment](https://developers.cloudflare.com/workers/get-started/dashboard/),
[Workers Builds configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/),
[build environment](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/),
[branch builds](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/),
[Workers Request options and redirects](https://developers.cloudflare.com/workers/runtime-apis/request/),
[Worker custom-port behavior](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#allow-specifying-a-custom-port-when-making-a-subrequest-with-the-fetch-api),
[Worker Access protection and authenticated identity](https://developers.cloudflare.com/workers/configuration/cloudflare-access/),
[Full (strict) origin encryption](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/),
[Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/), and
[custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
