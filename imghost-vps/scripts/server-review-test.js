'use strict';

// HTTP regressions for imported records and untrusted request bodies. All
// storage/database calls are replaced before creating the real Express app;
// no local configuration, credentials, session secret or database is loaded.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');

const db = require('../src/db');
const store = require('../src/store');
const logger = require('../src/logger');
const session = require('../src/session');
const backup = require('../src/backup');
const { createApp } = require('../src/server');

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TEST_SECRET = 'server-review-test-secret-with-no-persistent-file';
const UPLOAD_CODE = 'TEST-UPLOAD';

async function fixture(t, { rateLimits } = {}) {
  const uploadsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'imghost-server-review-'));
  const state = {
    images: [], validations: [], consumed: [], selectedIds: [], deletedIds: [], logs: [], nextId: 1,
    restoreCalls: [], backupCreates: 0, backupCreateError: null, databaseClosed: 0, databaseReconnects: 0, schemaInitializations: 0,
    duringRestore: null, restoreOptions: [], restoredConfig: true, legacyConfigMissing: false, restoreError: null
  };
  const stub = (object, method, implementation) => t.mock.method(object, method, implementation);
  stub(db, 'query', async (sql, params = []) => {
    // Only the real management-session lookup is permitted. Any accidental
    // database dependency fails the request instead of connecting externally.
    assert.match(sql, /SELECT `token_hash` FROM `tokens`/);
    assert.match(sql, /`consumed_at` IS NOT NULL/);
    assert.equal(params[0], 7);
    return [{ token_hash: 'a'.repeat(64) }];
  });
  stub(store, 'utcNow', () => '2026-01-01 00:00:00');
  stub(db, 'close', async () => { state.databaseClosed++; });
  stub(db, 'connect', async () => { state.databaseReconnects++; });
  stub(db, 'initializeSchema', async () => { state.schemaInitializations++; });
  stub(backup, 'createBackup', async (config, hooks = {}) => {
    state.backupCreates++;
    try {
      await hooks.beforeSnapshot?.();
      if (state.backupCreateError) throw state.backupCreateError;
      if (state.duringSnapshot) await state.duringSnapshot();
    } finally { await hooks.afterSnapshot?.(); }
    if (state.duringCompression) await state.duringCompression();
    return { file: '/private/backups/test.zip', images: 2 };
  });
  stub(backup, 'restoreBackup', async (config, archivePath, hooks) => {
    if (state.restoreError) throw state.restoreError;
    state.restoreCalls.push(archivePath);
    state.restoreOptions.push(hooks.restoreConfig);
    await hooks.beforeImport();
    if (state.duringRestore) await state.duringRestore();
    await hooks.afterRestore({ restored: true });
    return { images: 2, configRestored: state.restoredConfig && hooks.restoreConfig, restartRequired: state.restoredConfig && hooks.restoreConfig, legacyConfigMissing: state.legacyConfigMissing };
  });
  stub(store, 'findImageBySlug', async (slug) => state.images.find((row) => row.custom_slug === slug) || null);
  stub(store, 'findImageByPublicId', async (id) => state.images.find((row) => row.public_id === id) || null);
  stub(store, 'findImageByIdentifier', async (id) =>
    state.images.find((row) => row.custom_slug === id) || state.images.find((row) => row.public_id === id) || null
  );
  stub(store, 'listImages', async () => state.images.slice());
  stub(store, 'getImagesByIds', async (ids) => {
    state.selectedIds.push(ids.slice());
    const keys = new Set(ids.map(String));
    return state.images.filter((row) => keys.has(String(row.id)));
  });
  stub(store, 'deleteImageRecords', async (ids) => {
    state.deletedIds.push(ids.slice());
    const keys = new Set(ids.map(String));
    const before = state.images.length;
    state.images = state.images.filter((row) => !keys.has(String(row.id)));
    return before - state.images.length;
  });
  stub(store, 'isTokenValid', async (type, code) => {
    state.validations.push({ type, code });
    return type === 'upload' && code === UPLOAD_CODE;
  });
  stub(store, 'consumeToken', async (type, code) => {
    state.consumed.push({ type, code });
    return type === 'upload' && code === UPLOAD_CODE ? { id: 8, expires_at: null } : null;
  });
  stub(store, 'slugExists', async (slug) => state.images.some((row) => row.custom_slug === slug || row.public_id === slug));
  stub(store, 'publicIdExists', async (id) => state.images.some((row) => row.public_id === id || row.custom_slug === id));
  stub(store, 'insertImage', async (image) => {
    const id = state.nextId++;
    state.images.push({
      id, public_id: image.publicId, original_filename: image.originalFilename,
      stored_filename: image.storedFilename, custom_slug: image.customSlug,
      mime_type: image.mimeType, byte_size: image.byteSize, upload_time: '2026-01-01 00:00:00'
    });
    return id;
  });
  for (const level of ['info', 'warn', 'error']) {
    stub(logger, level, (...args) => state.logs.push({ level, args }));
  }

  const config = {
    domain: 'http://images.example.test', uploadsDir,
    backup: { enabled: true, directory: path.join(uploadsDir, 'backups'), maxUploadSizeBytes: 1024 * 1024 },
    rateLimits,
    publicDir: path.join(__dirname, '..', 'public'), maxFileSizeBytes: 1024,
    allowSvg: false, publicIdLength: 6, trustProxy: false, phpMyAdminEnabled: false,
    codeGenerator: { enabled: false }
  };
  const app = createApp(config, TEST_SECRET);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
    await fs.rm(uploadsDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = `${session.COOKIE_NAME}=${session.create(TEST_SECRET, { tokenId: 7, tokenHash: 'a'.repeat(64), ttlSeconds: 60 })}`;
  const request = (route, options) => fetch(base + route, options);
  const postJson = (route, value) => request(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(value)
  });
  const upload = (form, headers = {}) => request('/api/upload', { method: 'POST', headers, body: form });
  return { state, config, app, server, base, cookie, request, postJson, upload };
}

function imageRow(overrides = {}) {
  return {
    id: 1, public_id: 'Ab12Cd', original_filename: 'restored.png',
    stored_filename: 'a'.repeat(32) + '.png', custom_slug: null,
    mime_type: 'image/png', byte_size: PNG_BYTES.length, upload_time: '2026-01-01 00:00:00',
    ...overrides
  };
}

function imageForm({ code = UPLOAD_CODE, field = 'image', bytes = PNG_BYTES } = {}) {
  const form = new FormData();
  if (code !== null) form.append('code', code);
  form.append(field, new Blob([bytes], { type: 'image/png' }), 'test.png');
  return form;
}

async function expectJsonError(response, status, error) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, error);
  return body;
}

test('image delivery and snippets preserve imported records', async (t) => {
  await t.test('missing GET/HEAD files retain metadata and the same URL serves a later restore', async (t) => {
    const f = await fixture(t);
    const row = imageRow();
    f.state.images.push(row);
    for (const method of ['GET', 'HEAD']) {
      const response = await f.request('/i/' + row.public_id, { method });
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('content-disposition'), null);
      await response.arrayBuffer();
      assert.equal(f.state.images[0], row);
      assert.deepEqual(f.state.deletedIds, []);
    }
    await fs.writeFile(path.join(f.config.uploadsDir, row.stored_filename), PNG_BYTES);
    const restored = await f.request('/i/' + row.public_id);
    assert.equal(restored.status, 200);
    assert.equal(restored.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), PNG_BYTES);
    assert.equal(f.state.images[0], row);
    assert.deepEqual(f.state.deletedIds, []);
  });

  await t.test('management listing escapes imported filenames in HTML and Markdown snippets', async (t) => {
    const f = await fixture(t);
    const filename = `photo["<&>'\\].png`;
    f.state.images.push(imageRow({ id: '18446744073709551615', original_filename: filename }));
    const response = await f.request('/api/manage/images', { headers: { Cookie: f.cookie } });
    assert.equal(response.status, 200);
    const { images } = await response.json();
    assert.equal(images.length, 1);
    assert.equal(images[0].id, '18446744073709551615');
    assert.equal(images[0].filename, filename);
    const url = f.config.domain + '/i/Ab12Cd';
    assert.equal(images[0].html, `<img src="${url}" alt="photo[&quot;&lt;&amp;&gt;&#39;\\].png">`);
    assert.equal(images[0].markdown, String.raw`![photo\["<&>'\\\].png](` + url + ')');
  });
});

test('management writes use the configured public origin, while non-browser clients remain supported', async (t) => {
  const f = await fixture(t);
  for (const route of ['login', 'logout', 'delete', 'backups/create', 'backups/restore']) {
    for (const headers of [{ Origin: 'https://images.example.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const response = await f.request('/api/manage/' + route, { method: 'POST', headers: { Cookie: f.cookie, ...headers } });
      await expectJsonError(response, 403, 'cross_origin_request');
      assert.equal(response.headers.get('set-cookie'), null);
    }
  }
  assert.deepEqual(f.state.consumed, []);
  assert.equal(f.state.backupCreates, 0);
  const accepted = await f.request('/api/manage/backups/create', {
    method: 'POST', headers: { Cookie: f.cookie, Origin: f.config.domain, 'Sec-Fetch-Site': 'same-origin' }
  });
  assert.equal(accepted.status, 201);
  assert.equal((await f.postJson('/api/manage/backups/create', {})).status, 201);
});

test('public upload and management code endpoints throttle repeated attempts by IP', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 60; i += 1) {
    const response = await f.request('/api/upload/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: `WRONG-${i}` })
    });
    assert.equal(response.status, 401);
  }
  const validationCount = f.state.validations.length;
  const uploadLimited = await f.request('/api/upload/validate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'WRONG-EXTRA' })
  });
  assert.equal(uploadLimited.status, 429);
  assert.ok(Number(uploadLimited.headers.get('retry-after')) > 0 && Number(uploadLimited.headers.get('retry-after')) <= 900);
  assert.equal((await uploadLimited.json()).error, 'rate_limited');
  assert.equal(f.state.validations.length, validationCount, 'blocked attempts do not query token storage');
  const directUploadLimited = await f.request('/api/upload', { method: 'POST', headers: { 'X-Upload-Code': 'WRONG-EXTRA' } });
  assert.equal(directUploadLimited.status, 429, 'the multipart route shares the validation limit');
  assert.equal(f.state.validations.length, validationCount, 'blocked multipart attempts do not query token storage');

  for (let i = 0; i < 10; i += 1) {
    const response = await f.request('/api/manage/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: `WRONG-${i}` })
    });
    assert.equal(response.status, 401);
  }
  const loginAttempts = f.state.consumed.length;
  const loginLimited = await f.request('/api/manage/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'WRONG-EXTRA' })
  });
  assert.equal(loginLimited.status, 429);
  assert.ok(Number(loginLimited.headers.get('retry-after')) > 0 && Number(loginLimited.headers.get('retry-after')) <= 900);
  assert.equal(f.state.consumed.length, loginAttempts, 'blocked attempts do not query token storage');
});

test('configured authentication rate limits override defaults', async (t) => {
  const f = await fixture(t, { rateLimits: {
    windowMinutes: 2,
    uploadRequestsPerWindow: 2,
    managementLoginRequestsPerWindow: 3
  } });
  for (let i = 0; i < 2; i += 1) {
    const response = await f.request('/api/upload/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: `WRONG-${i}` })
    });
    assert.equal(response.status, 401);
  }
  assert.equal((await f.request('/api/upload/validate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'WRONG-EXTRA' })
  })).status, 429);

  for (let i = 0; i < 3; i += 1) {
    const response = await f.request('/api/manage/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: `WRONG-${i}` })
    });
    assert.equal(response.status, 401);
  }
  const limited = await f.request('/api/manage/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'WRONG-EXTRA' })
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0 && Number(limited.headers.get('retry-after')) <= 120);
});

test('single image lookup preserves custom-slug precedence for imported collisions', async (t) => {
  const f = await fixture(t);
  const idBytes = Buffer.from('id-match');
  const slugBytes = Buffer.from('slug-match');
  const idMatch = imageRow({ id: 1, public_id: 'collision', stored_filename: 'b'.repeat(32) + '.png', byte_size: idBytes.length });
  const slugMatch = imageRow({ id: 2, public_id: 'other', custom_slug: 'collision', stored_filename: 'c'.repeat(32) + '.png', byte_size: slugBytes.length });
  f.state.images.push(idMatch, slugMatch);
  await fs.writeFile(path.join(f.config.uploadsDir, idMatch.stored_filename), idBytes);
  await fs.writeFile(path.join(f.config.uploadsDir, slugMatch.stored_filename), slugBytes);

  const response = await f.request('/i/collision');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'slug-match');
});

test('backup list, create, download, and restore routes require management access', async (t) => {
  const f = await fixture(t);
  const backupDir = f.config.backup.directory;
  await fs.mkdir(backupDir, { recursive: true });
  const serverBackup = backup.archiveName(new Date(2026, 11, 2, 3, 0, 0, 0));
  await fs.writeFile(path.join(backupDir, serverBackup), 'server zip bytes');
  await fs.writeFile(path.join(backupDir, 'unrelated.zip'), 'not a managed backup');

  assert.equal((await f.request('/api/manage/backups')).status, 401);
  assert.equal((await f.postJson('/api/manage/backups/create', {})).status, 201);
  assert.equal(f.state.backupCreates, 1);
  const listed = await f.request('/api/manage/backups', { headers: { Cookie: f.cookie } });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).backups.map(item => item.name), [serverBackup]);

  const downloaded = await f.request(`/api/manage/backups/${encodeURIComponent(serverBackup)}/download`, { headers: { Cookie: f.cookie } });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-type'), 'application/zip');
  assert.equal(downloaded.headers.get('cache-control'), 'no-store');
  assert.equal(await downloaded.text(), 'server zip bytes');
  assert.equal((await f.request('/api/manage/backups/..%2Funrelated.zip/download', { headers: { Cookie: f.cookie } })).status, 404);

  const unauthenticatedForm = new FormData();
  unauthenticatedForm.append('backup', new Blob(['zip bytes']), 'outside.zip');
  assert.equal((await f.request('/api/manage/backups/restore', { method: 'POST', body: unauthenticatedForm })).status, 401);
  assert.deepEqual(f.state.restoreCalls, [], 'authentication runs before parsing the ZIP upload');

  f.state.duringRestore = async () => {
    const response = await f.request('/api/health');
    assert.equal(response.status, 503, 'API traffic is paused during the database import');
  };
  const selectedRestore = await f.postJson('/api/manage/backups/restore', { filename: serverBackup });
  assert.equal(selectedRestore.status, 200);
  assert.equal((await selectedRestore.json()).images, 2);
  assert.equal(f.state.restoreOptions[0], true, 'restores saved config by default for older clients');

  const uploadedForm = new FormData();
  uploadedForm.append('backup', new Blob(['uploaded zip bytes']), 'external.zip');
  const uploadedRestore = await f.request('/api/manage/backups/restore', {
    method: 'POST', headers: { Cookie: f.cookie }, body: uploadedForm
  });
  assert.equal(uploadedRestore.status, 200);
  assert.equal(await fs.readFile(f.state.restoreCalls[1]).catch(error => error.code), 'ENOENT', 'uploaded ZIP is removed after restore');
  assert.equal(f.state.databaseClosed, 2);
  assert.equal(f.state.databaseReconnects, 2);
  assert.equal(f.state.schemaInitializations, 2);
});

test('management restore controls config restoration and reports the required restart', async (t) => {
  const f = await fixture(t);
  const form = new FormData();
  form.append('backup', new Blob(['uploaded zip bytes']), 'external.zip');
  form.append('restoreConfig', 'true');
  const response = await f.request('/api/manage/backups/restore', {
    method: 'POST', headers: { Cookie: f.cookie }, body: form
  });
  assert.equal(response.status, 200);
  const restored = await response.json();
  assert.equal(restored.configRestored, true);
  assert.equal(restored.restartRequired, true);
  assert.match(restored.message, /systemctl restart imagehost/);

  const dataOnly = new FormData();
  dataOnly.append('backup', new Blob(['zip']), 'external.zip');
  dataOnly.append('restoreConfig', 'false');
  const kept = await f.request('/api/manage/backups/restore', {
    method: 'POST', headers: { Cookie: f.cookie }, body: dataOnly
  });
  assert.equal(kept.status, 200);
  assert.equal((await kept.json()).configRestored, false);
  assert.deepEqual(f.state.restoreOptions, [true, false]);

  const invalid = await f.postJson('/api/manage/backups/restore', { restoreConfig: 'yes', filename: 'test.zip' });
  assert.equal(invalid.status, 400);
  assert.equal(f.state.restoreCalls.length, 2);
});

test('config validation and permission failures return actionable errors before restore', async (t) => {
  const f = await fixture(t);
  for (const [code, status, apiCode] of [
    ['INVALID_BACKUP_CONFIG', 400, 'invalid_backup_config'],
    ['BACKUP_CONFIG_NOT_WRITABLE', 503, 'backup_config_not_writable']
  ]) {
    f.state.restoreError = Object.assign(new Error('Saved config cannot be restored.'), { code });
    const form = new FormData();
    form.append('backup', new Blob(['zip']), 'external.zip');
    const result = await f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
    assert.equal(result.status, status);
    assert.equal((await result.json()).error, apiCode);
  }
  assert.equal(f.state.databaseClosed, 0);
});

test('older data-only backups keep current config and still migrate the restored database', async (t) => {
  const f = await fixture(t);
  f.state.restoredConfig = false;
  f.state.legacyConfigMissing = true;
  const form = new FormData();
  form.append('backup', new Blob(['legacy zip']), 'legacy.zip');
  const result = await f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.configRestored, false);
  assert.equal(data.restartRequired, false);
  assert.match(data.message, /older backup has no config.json/);
  assert.equal(f.state.schemaInitializations, 1);
});

test('backup creation reports missing ZIP tools as a clear temporary service error', async (t) => {
  const f = await fixture(t);
  f.state.backupCreateError = Object.assign(
    new Error('The ZIP backup tools are missing. Install them with: apt-get update && apt-get install -y zip unzip'),
    { code: 'BACKUP_COMMAND_MISSING' }
  );
  const response = await f.postJson('/api/manage/backups/create', {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: 'backup_dependency_missing',
    message: 'The ZIP backup tools are missing. Install them with: apt-get update && apt-get install -y zip unzip'
  });
});

test('database deletion failure preserves image bytes and the working link', async (t) => {
  const f = await fixture(t);
  const row = imageRow({ custom_slug: 'reusable' });
  f.state.images.push(row);
  await fs.writeFile(path.join(f.config.uploadsDir, row.stored_filename), PNG_BYTES);
  t.mock.method(store, 'deleteImageRecords', async () => { throw new Error('database unavailable'); });
  await expectJsonError(await f.postJson('/api/manage/delete', { id: row.id }), 500, 'server_error');
  const image = await f.request('/i/reusable');
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('cache-control'), 'public, no-cache');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_BYTES);
});

test('only exact stored names and known image response types are served after import', async (t) => {
  const f = await fixture(t);
  const row = imageRow();
  const file = path.join(f.config.uploadsDir, row.stored_filename);
  await fs.writeFile(file, PNG_BYTES);
  f.state.images.push(row);
  row.mime_type = 'application/octet-stream';
  assert.equal((await f.request('/i/' + row.public_id)).status, 404);
  row.mime_type = 'image/png';
  row.stored_filename = 'old-directory/' + row.stored_filename;
  assert.equal((await f.request('/i/' + row.public_id)).status, 404);
  const result = await f.postJson('/api/manage/delete', { id: row.id });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).orphanedFiles.length, 1);
  assert.deepEqual(await fs.readFile(file), PNG_BYTES);
});

test('management deletion keeps decimal BIGINT IDs exact', async (t) => {
  await t.test('canonicalizes/deduplicates decimal strings and retains large IDs through the store and response', async (t) => {
    const f = await fixture(t);
    f.state.images.push(
      imageRow({ id: 42 }),
      imageRow({ id: '9007199254740992', stored_filename: 'b'.repeat(32) + '.png' }),
      imageRow({ id: '18446744073709551615', stored_filename: 'c'.repeat(32) + '.png' })
    );
    const response = await f.postJson('/api/manage/delete', { ids: [
      '00042', 42, ' 00042 ', '0009007199254740992', '9007199254740992',
      '18446744073709551615', '18446744073709551614', '18446744073709551616',
      9007199254740992, 1.2, -1, '0', '2e2', '2.0', null, {}
    ] });
    assert.equal(response.status, 200);
    const expectedIds = [42, '9007199254740992', '18446744073709551615', '18446744073709551614'];
    assert.deepEqual(f.state.selectedIds, [expectedIds]);
    assert.deepEqual(f.state.deletedIds, [expectedIds.slice(0, 3)], 'only matched rows may be removed');
    const body = await response.json();
    assert.deepEqual(body.deleted, [42, '9007199254740992', '18446744073709551615']);
    assert.deepEqual(body.notFound, ['18446744073709551614']);
    assert.equal(f.state.images.length, 0);
  });

  await t.test('unsafe JSON numbers and IDs outside uint64 cannot reach deletion', async (t) => {
    const f = await fixture(t);
    await expectJsonError(await f.postJson('/api/manage/delete', { ids: [
      9007199254740992, 18446744073709551615, '18446744073709551616',
      '-1', 0, 1.5, '1e3', '1.0', 'not-an-id', null, true, {}, []
    ] }), 400, 'no_ids');
    assert.deepEqual(f.state.selectedIds, []);
    assert.deepEqual(f.state.deletedIds, []);
  });

  await t.test('legacy single numeric ID deletion still works', async (t) => {
    const f = await fixture(t);
    f.state.images.push(imageRow({ id: 42 }));
    const response = await f.postJson('/api/manage/delete', { id: 42 });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).deleted, [42]);
    assert.deepEqual(f.state.deletedIds, [[42]]);
  });
});

test('client parser failures return safe HTTP errors without leaking request fragments', async (t) => {
  const routes = [
    ['/api/upload/validate', 3 * 1024],
    ['/api/manage/login', 11 * 1024],
    ['/api/manage/delete', 33 * 1024]
  ];
  for (const [route, oversize] of routes) {
    await t.test(route, async (t) => {
      const f = await fixture(t);
      const secretFragment = 'PRIVATE-CODE-SHOULD-NOT-BE-LOGGED';
      const send = (body, headers = {}) => f.request(route, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: f.cookie, ...headers }, body
      });
      const malformed = await expectJsonError(await send(`{"code":"${secretFragment}",`), 400, 'invalid_json');
      assert.ok(!JSON.stringify(malformed).includes(secretFragment));
      await expectJsonError(await send(JSON.stringify({ code: 'x'.repeat(oversize) })), 413, 'too_large');
      await expectJsonError(await send('{}', { 'Content-Encoding': 'unsupported-test-encoding' }), 415, 'unsupported_encoding');
      await expectJsonError(await send('{}', { 'Content-Type': 'application/json; charset=iso-8859-1' }), 415, 'unsupported_encoding');
      assert.deepEqual(f.state.validations, []);
      assert.deepEqual(f.state.consumed, []);
      assert.deepEqual(f.state.deletedIds, []);
      assert.deepEqual(f.state.logs.filter((entry) => entry.level === 'error'), []);
      assert.ok(!JSON.stringify(f.state.logs).includes(secretFragment));
    });
  }
});

test('multipart upload authentication and limits preserve normal uploads', async (t) => {
  await t.test('an invalid header rejects before parsing even a malformed multipart body', async (t) => {
    const f = await fixture(t);
    const response = await f.request('/api/upload', {
      method: 'POST', headers: { 'X-Upload-Code': 'INVALID-CODE', 'Content-Type': 'multipart/form-data' },
      body: 'not-a-multipart-body'
    });
    await expectJsonError(response, 401, 'invalid_code');
    assert.deepEqual(f.state.validations, [{ type: 'upload', code: 'INVALID-CODE' }]);
    assert.deepEqual(f.state.consumed, []);
    assert.deepEqual(f.state.logs, []);
  });

  await t.test('legacy body codes and header-only codes still upload actual image bytes', async (t) => {
    const f = await fixture(t);
    for (const headerOnly of [false, true]) {
      const response = await f.upload(imageForm({ code: headerOnly ? null : UPLOAD_CODE }), headerOnly ? { 'X-Upload-Code': UPLOAD_CODE } : {});
      assert.equal(response.status, 201);
      const result = await response.json();
      assert.equal(result.ok, true);
      assert.equal(result.mime, 'image/png');
      assert.equal(result.size, PNG_BYTES.length);
      const row = f.state.images.find((image) => image.id === result.id);
      assert.ok(row);
      assert.deepEqual(await fs.readFile(path.join(f.config.uploadsDir, row.stored_filename)), PNG_BYTES);
      assert.equal(result.html, `<img src="${result.url}" alt="test.png">`);
      assert.equal(result.markdown, `![test.png](${result.url})`);
    }
    assert.equal(f.state.consumed.length, 2);
    assert.ok(f.state.consumed.every(({ type, code }) => type === 'upload' && code === UPLOAD_CODE));
  });

  await t.test('Multer field/count/size errors are safe and leave upload codes unconsumed', async (t) => {
    const f = await fixture(t);
    await expectJsonError(await f.upload(imageForm({ field: 'unexpected-field' })), 400, 'invalid_upload');
    const twoFiles = imageForm();
    twoFiles.append('image', new Blob([PNG_BYTES], { type: 'image/png' }), 'second.png');
    await expectJsonError(await f.upload(twoFiles), 400, 'invalid_upload');
    const tooManyFields = imageForm();
    for (let index = 0; index < 11; index++) tooManyFields.append('field' + index, 'value');
    await expectJsonError(await f.upload(tooManyFields), 400, 'invalid_upload');
    const longField = imageForm();
    longField.append('slug', 'x'.repeat(8193));
    await expectJsonError(await f.upload(longField), 400, 'invalid_upload');
    await expectJsonError(await f.upload(imageForm({ bytes: Buffer.alloc(1025) })), 413, 'too_large');
    assert.deepEqual(f.state.consumed, []);
    assert.deepEqual(f.state.images, []);
    assert.deepEqual(await fs.readdir(f.config.uploadsDir), []);
    assert.deepEqual(f.state.logs.filter((entry) => entry.level === 'error'), []);
    // Error responses must also release their admission slot.
    const valid = await f.upload(imageForm());
    assert.equal(valid.status, 201);
    await valid.arrayBuffer();
  });
});

// Leave a real HTTP multipart body unfinished so Multer must retain its slot.
// The server's request event runs after Express has synchronously admitted this
// body-only request, avoiding sleeps or assumptions about network timing.
async function openSlowUpload(t, f, sequence) {
  const boundary = 'server-review-boundary-' + sequence;
  let resolveIncoming;
  let resolveClosed;
  const incoming = new Promise((resolve) => { resolveIncoming = resolve; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const listener = (request, response) => {
    if (request.headers['x-test-stream'] !== String(sequence)) return;
    f.server.off('request', listener);
    response.once('close', resolveClosed);
    resolveIncoming(response);
  };
  f.server.on('request', listener);
  const request = http.request(f.base + '/api/upload', {
    method: 'POST', headers: {
      'Content-Type': 'multipart/form-data; boundary=' + boundary,
      'X-Test-Stream': String(sequence)
    }
  });
  const completed = new Promise((resolve, reject) => {
    request.once('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.once('error', reject);
    });
    request.once('error', reject);
  });
  // An intentional client abort rejects the response promise; retain that
  // rejection for callers without producing an unhandled-rejection failure.
  completed.catch(() => {});
  t.after(() => {
    f.server.off('request', listener);
    request.destroy();
  });
  request.write(`--${boundary}\r\nContent-Disposition: form-data; name="code"\r\n\r\n${UPLOAD_CODE}\r\n`);
  request.write(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="slow.png"\r\nContent-Type: image/png\r\n\r\n`);
  request.write(PNG_BYTES);
  const response = await incoming;
  assert.equal(response.headersSent, false, 'The streaming upload was admitted and is waiting for its final boundary');
  return {
    abort: async () => { request.destroy(); await closed; },
    finish: async () => { request.end(`\r\n--${boundary}--\r\n`); return completed; }
  };
}

test('four concurrent multipart bodies are bounded and slots release exactly once on finish/close', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const streams = [];
  for (let sequence = 0; sequence < 4; sequence++) streams.push(await openSlowUpload(t, f, sequence));

  const busy = await f.upload(imageForm());
  assert.equal(busy.headers.get('retry-after'), '1');
  await expectJsonError(busy, 503, 'upload_busy');
  assert.deepEqual(f.state.consumed, []);
  const health = await f.request('/api/health');
  assert.equal(health.status, 200);
  await health.arrayBuffer();

  // Header authentication runs before admission, including while saturated.
  await expectJsonError(await f.upload(imageForm(), { 'X-Upload-Code': 'INVALID-CODE' }), 401, 'invalid_code');

  assert.equal((await streams[0].finish()).status, 201);
  const afterFinish = await f.upload(imageForm());
  assert.equal(afterFinish.status, 201);
  await afterFinish.arrayBuffer();

  await streams[1].abort();
  await openSlowUpload(t, f, 4);
  await openSlowUpload(t, f, 5);
  // If both finish and close decrement the same slot, this request would slip
  // through; if an abort leaks a slot, the second new stream is rejected above.
  const busyAgain = await f.upload(imageForm());
  assert.equal(busyAgain.headers.get('retry-after'), '1');
  await expectJsonError(busyAgain, 503, 'upload_busy');
  assert.equal(f.state.consumed.length, 2);
});

test('disconnects cannot release parsed upload buffers while database validation remains pending', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const pending = [];
  let resolveAllEntered;
  const allEntered = new Promise((resolve) => { resolveAllEntered = resolve; });
  t.mock.method(store, 'isTokenValid', async (type, code) => {
    f.state.validations.push({ type, code });
    if (pending.length < 4) {
      await new Promise((resolve) => {
        pending.push(resolve);
        if (pending.length === 4) resolveAllEntered();
      });
    }
    return type === 'upload' && code === UPLOAD_CODE;
  });

  try {
    const streams = [];
    for (let sequence = 10; sequence < 14; sequence++) streams.push(await openSlowUpload(t, f, sequence));
    // Send every final multipart boundary. A validation call now proves that
    // Multer has already parsed the complete body and retains its image buffer.
    for (const stream of streams) stream.finish().catch(() => {});
    await allEntered;
    assert.equal(f.state.validations.length, 4);
    for (const stream of streams) await stream.abort();

    const busy = await f.upload(imageForm());
    assert.equal(busy.headers.get('retry-after'), '1');
    await expectJsonError(busy, 503, 'upload_busy');
    assert.equal(f.state.validations.length, 4, 'The fifth multipart body was rejected before handler validation');
    assert.deepEqual(f.state.consumed, []);

    for (const resolve of pending) resolve();
    // Drain the resumed validation/handler/finally microtasks, including
    // request-disconnect checks, before examining effects or opening a new body.
    await new Promise(setImmediate);
    assert.deepEqual(f.state.consumed, [], 'Aborted uploads must not consume a one-time code');
    assert.deepEqual(f.state.images, []);
    assert.deepEqual(await fs.readdir(f.config.uploadsDir), [], 'Aborted uploads must not write image files');

    const retry = await f.upload(imageForm());
    assert.equal(retry.status, 201, 'Validation completion must release the retained upload slots');
    const result = await retry.json();
    assert.equal(result.id, 1);
    assert.equal(f.state.consumed.length, 1);
    assert.equal(f.state.images.length, 1);
    assert.deepEqual(await fs.readFile(path.join(f.config.uploadsDir, f.state.images[0].stored_filename)), PNG_BYTES);
  } finally {
    // Never leave database stand-ins pending after an assertion failure.
    for (const resolve of pending) resolve();
    await new Promise(setImmediate);
  }
});


test('restore rechecks management authorization after preparation and before closing the database', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  t.mock.method(db, 'query', async () => ++checks === 1 ? [{ token_hash: 'a'.repeat(64) }] : []);
  const form = new FormData();
  form.append('backup', new Blob(['zip']), 'test.zip');
  const response = await f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
  await expectJsonError(response, 401, 'unauthorized');
  assert.equal(checks, 2);
  assert.equal(f.state.databaseClosed, 0);
  assert.equal((await f.request('/api/health')).status, 200);
});

test('restore aliases accepted by Express do not wait on their own request', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  for (const route of ['/api/manage/backups/restore/', '/API/MANAGE/BACKUPS/RESTORE']) {
    const form = new FormData();
    form.append('backup', new Blob(['zip']), 'external.zip');
    const response = await f.request(route, { method: 'POST', headers: { Cookie: f.cookie }, body: form });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.equal(f.state.databaseClosed, 2);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('a competing restore failure cannot reopen API traffic during the active restore', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const firstEntered = deferred();
  const secondEntered = deferred();
  const startImport = deferred();
  const rejectSecond = deferred();
  const importPaused = deferred();
  const completeImport = deferred();
  let calls = 0;
  t.mock.method(backup, 'restoreBackup', async (config, archive, hooks) => {
    if (++calls === 2) {
      secondEntered.resolve();
      await rejectSecond.promise;
      throw new Error('Another restore owns the operation lock.');
    }
    firstEntered.resolve();
    await startImport.promise;
    await hooks.beforeImport();
    importPaused.resolve();
    try { await completeImport.promise; }
    finally { await hooks.afterRestore({ restored: true }); }
    return { images: 0 };
  });
  const restore = () => {
    const form = new FormData();
    form.append('backup', new Blob(['zip']), 'external.zip');
    return f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
  };
  const first = restore();
  await firstEntered.promise;
  const second = restore();
  await secondEntered.promise;
  try {
    startImport.resolve();
    rejectSecond.resolve();
    assert.equal((await second).status, 500);
    await importPaused.promise;
    await expectJsonError(await f.request('/api/health'), 503, 'restore_in_progress');
    await expectJsonError(await restore(), 503, 'restore_in_progress');
    assert.equal(calls, 2, 'new restores cannot begin while the database is paused');
  } finally {
    startImport.resolve();
    rejectSecond.resolve();
    completeImport.resolve();
  }
  assert.equal((await first).status, 200);
  assert.equal((await f.request('/api/health')).status, 200);
});

test('restore waits for disconnected upload database work and file writes to finish', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const consumeEntered = deferred();
  const finishConsumption = deferred();
  const drainStarted = deferred();
  t.mock.method(store, 'consumeToken', async (type, code) => {
    f.state.consumed.push({ type, code });
    consumeEntered.resolve();
    await finishConsumption.promise;
    return { id: 8, expires_at: null };
  });
  t.mock.method(db, 'close', async () => {
    assert.equal(f.state.images.length, 1, 'the disconnected upload has committed its image before the database closes');
    const row = f.state.images[0];
    assert.deepEqual(await fs.readFile(path.join(f.config.uploadsDir, row.stored_filename)), PNG_BYTES);
    f.state.databaseClosed++;
  });
  t.mock.method(backup, 'restoreBackup', async (config, archive, hooks) => {
    const drained = hooks.beforeImport();
    drainStarted.resolve();
    await drained;
    await hooks.afterRestore({ restored: true });
    return { images: 0 };
  });
  const stream = await openSlowUpload(t, f, 100);
  stream.finish().catch(() => {});
  await consumeEntered.promise;
  await stream.abort();
  const form = new FormData();
  form.append('backup', new Blob(['zip']), 'external.zip');
  const restoration = f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
  try {
    await drainStarted.promise;
    await new Promise(setImmediate);
    assert.equal(f.state.databaseClosed, 0, 'a client disconnect does not end pending API work');
    await expectJsonError(await f.request('/api/health'), 503, 'restore_in_progress');
  } finally { finishConsumption.resolve(); }
  assert.equal((await restoration).status, 200);
  assert.equal(f.state.databaseClosed, 1);
});

test('uploaded restore archives stay in private directories and every parser outcome removes them', async (t) => {
  const f = await fixture(t);
  const created = [];
  const permissions = [];
  const cleanups = new Map();
  const originalMkdtemp = fs.mkdtemp;
  const originalChmod = fs.chmod;
  const originalRm = fs.rm;
  t.mock.method(fs, 'mkdtemp', async (...args) => {
    const directory = await originalMkdtemp(...args);
    if (path.basename(directory).startsWith('imagehost-upload-restore-')) {
      created.push(directory);
      cleanups.set(directory, deferred());
    }
    return directory;
  });
  t.mock.method(fs, 'chmod', async (target, mode) => {
    permissions.push({ target, mode });
    return originalChmod(target, mode);
  });
  t.mock.method(fs, 'rm', async (target, options) => {
    await originalRm(target, options);
    cleanups.get(target)?.resolve();
  });
  f.state.duringRestore = async () => {
    const archive = f.state.restoreCalls.at(-1);
    const directory = path.dirname(archive);
    assert.ok(created.includes(directory));
    assert.equal(path.basename(archive), 'backup.zip');
    assert.ok(permissions.some((entry) => entry.target === directory && entry.mode === 0o700));
    if (process.platform !== 'win32') assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal(await fs.readFile(archive, 'utf8'), 'private archive');
  };
  for (const scenario of ['valid', 'invalid-controls', 'wrong-field', 'wrong-extension']) {
    const form = new FormData();
    form.append(scenario === 'wrong-field' ? 'unexpected' : 'backup', new Blob(['private archive']), scenario === 'wrong-extension' ? 'secrets.txt' : 'external.zip');
    if (scenario === 'invalid-controls') form.append('restoreConfig', 'invalid');
    const response = await f.request('/api/manage/backups/restore', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
    assert.equal(response.status, scenario === 'valid' ? 200 : 400);
    await response.arrayBuffer();
    const directory = created.at(-1);
    await cleanups.get(directory).promise;
    assert.equal(await fs.stat(directory).catch((error) => error.code), 'ENOENT');
  }
  assert.equal(created.length, 4);
  assert.equal(f.state.restoreCalls.length, 1);
});


test('manual backups drain disconnected image writes and pause API only through the snapshot', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const insertEntered = deferred();
  const finishInsert = deferred();
  const beforeSnapshot = deferred();
  const originalInsert = store.insertImage;
  t.mock.method(store, 'insertImage', async (image) => {
    insertEntered.resolve();
    await finishInsert.promise;
    return originalInsert(image);
  });
  const originalCreate = backup.createBackup;
  t.mock.method(backup, 'createBackup', async (config, hooks) => originalCreate(config, {
    ...hooks,
    beforeSnapshot: async () => {
      const drained = hooks.beforeSnapshot();
      beforeSnapshot.resolve();
      await drained;
    }
  }));
  f.state.duringSnapshot = async () => {
    assert.equal(f.state.images.length, 1, 'snapshot begins after the pending image row is inserted');
    const row = f.state.images[0];
    assert.deepEqual(await fs.readFile(path.join(f.config.uploadsDir, row.stored_filename)), PNG_BYTES);
    for (const route of ['/api/health', '/api/health/?probe=1', '/API/HEALTH?probe=1']) {
      const health = await f.request(route);
      assert.equal(health.status, 200, 'liveness remains available during the snapshot');
      assert.deepEqual(await health.json(), { ok: true });
      const head = await f.request(route, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    }
    await expectJsonError(await f.request('/api/health', { method: 'POST' }), 503, 'backup_in_progress');
    await expectJsonError(await f.request('/api/site-settings'), 503, 'backup_in_progress');
  };
  f.state.duringCompression = async () => {
    assert.equal((await f.request('/api/health')).status, 200, 'traffic resumes before compression completes');
  };
  const stream = await openSlowUpload(t, f, 200);
  stream.finish().catch(() => {});
  await insertEntered.promise;
  await stream.abort();
  const creation = f.postJson('/api/manage/backups/create', {});
  try {
    await beforeSnapshot.promise;
    await expectJsonError(await f.request('/api/upload/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: UPLOAD_CODE })
    }), 503, 'backup_in_progress');
    assert.equal(f.state.images.length, 0, 'the snapshot is waiting for the disconnected write');
  } finally { finishInsert.resolve(); }
  assert.equal((await creation).status, 201);
  assert.equal(f.state.databaseClosed, 0, 'backups drain requests without closing the database pool');
});

test('manual and scheduled snapshot failures release their API maintenance pause', async (t) => {
  const f = await fixture(t);
  f.state.backupCreateError = new Error('Snapshot failure.');
  assert.equal((await f.postJson('/api/manage/backups/create', {})).status, 500);
  assert.equal((await f.request('/api/health')).status, 200);
  await assert.rejects(f.app.locals.createDataBackup(), /Snapshot failure/);
  assert.equal((await f.request('/api/health')).status, 200);
  assert.equal(f.state.backupCreates, 2);
});

test('a rejected scheduled backup cannot release the active snapshot pause', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const snapshotStarted = deferred();
  const completeSnapshot = deferred();
  let busy = false;
  t.mock.method(backup, 'createBackup', async (config, hooks) => {
    if (busy) throw new Error('Another backup owns the operation lock.');
    busy = true;
    try {
      try {
        await hooks.beforeSnapshot();
        snapshotStarted.resolve();
        await completeSnapshot.promise;
      } finally { await hooks.afterSnapshot(); }
      return { file: '/private/backups/test.zip', images: 0 };
    } finally { busy = false; }
  });
  const first = f.app.locals.createDataBackup();
  try {
    await snapshotStarted.promise;
    await assert.rejects(f.app.locals.createDataBackup(), /operation lock/);
    await expectJsonError(await f.request('/api/site-settings'), 503, 'backup_in_progress');
  } finally { completeSnapshot.resolve(); }
  await first;
  assert.equal((await f.request('/api/health')).status, 200);
});

test('a restore upload aborted while its private directory is created skips parsing and cleans up', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const directoryCreated = deferred();
  const returnDirectory = deferred();
  const responseClosed = deferred();
  const directoryRemoved = deferred();
  const originalMkdtemp = fs.mkdtemp;
  const originalRm = fs.rm;
  let directory;
  t.mock.method(fs, 'mkdtemp', async (...args) => {
    directory = await originalMkdtemp(...args);
    directoryCreated.resolve();
    await returnDirectory.promise;
    return directory;
  });
  t.mock.method(fs, 'rm', async (target, options) => {
    await originalRm(target, options);
    if (target === directory) directoryRemoved.resolve();
  });
  f.server.once('request', (request, response) => response.once('close', () => responseClosed.resolve()));
  const request = http.request(f.base + '/api/manage/backups/restore', {
    method: 'POST', headers: { Cookie: f.cookie, 'Content-Type': 'multipart/form-data; boundary=aborted-restore' }
  });
  request.on('error', () => {});
  t.after(() => request.destroy());
  request.end('--aborted-restore--\r\n');
  try {
    await directoryCreated.promise;
    request.destroy();
    await responseClosed.promise;
  } finally { returnDirectory.resolve(); }
  await directoryRemoved.promise;
  assert.deepEqual(f.state.restoreCalls, []);
  assert.equal(await fs.stat(directory).catch((error) => error.code), 'ENOENT');
});
