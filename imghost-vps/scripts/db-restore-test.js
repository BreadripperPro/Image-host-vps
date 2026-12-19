'use strict';

// Exercise the actual additive migration against a small legacy database model.
// No local credentials or live MariaDB instance are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function legacyDatabase() {
  const columns = new Map([
    ['images', new Set(['id', 'public_id', 'original_filename', 'stored_filename', 'mime_type', 'upload_time'])],
    ['tokens', new Set(['id', 'token_hash', 'type', 'created_at'])]
  ]);
  const indexes = new Map([
    ['images', new Map([['uq_images_public_id', { columns: ['public_id'], unique: true }]])],
    ['tokens', new Map([['uq_tokens_hash', { columns: ['token_hash'], unique: true }]])]
  ]);
  const records = {
    images: [{ id: '9007199254740993', public_id: 'Ab12Cd', stored_filename: '0123456789abcdef.png', original_filename: 'old photo.png' }],
    tokens: [{ id: '9007199254740995', token_hash: 'a'.repeat(64), type: 'management' }]
  };
  const statements = [];
  let releases = 0;
  const connection = {
    release() { releases++; },
    async query(sql, params = []) {
      statements.push({ sql, params });
      if (sql === 'SELECT 1') return [[{ value: 1 }]];
      const create = /^CREATE TABLE IF NOT EXISTS `([a-z_]+)`/.exec(sql);
      if (create) {
        if (!columns.has(create[1])) {
          columns.set(create[1], new Set([...sql.matchAll(/^\s*`([a-z_]+)`\s/gm)].map(match => match[1])));
          records[create[1]] = [];
        }
        return [{}];
      }
      if (sql.startsWith('SELECT COLUMN_NAME FROM information_schema.COLUMNS')) {
        return [[...columns.get(params[0])].map(name => ({ COLUMN_NAME: name }))];
      }
      if (sql.startsWith('SELECT INDEX_NAME FROM information_schema.STATISTICS')) {
        assert.deepEqual(Array.from(params), ['images', 'uq_images_custom_slug']);
        return [indexes.get(params[0]).has(params[1]) ? [{ INDEX_NAME: params[1] }] : []];
      }
      const add = /^ALTER TABLE `([a-z_]+)` ADD COLUMN `([a-z_]+)`/.exec(sql);
      if (add) {
        assert.ok(!columns.get(add[1]).has(add[2]), 'migration must never add an existing column');
        columns.get(add[1]).add(add[2]);
        return [{}];
      }
      const index = /^ALTER TABLE `([a-z_]+)` ADD UNIQUE KEY `([a-z_]+)` \(`([a-z_]+)`\)$/.exec(sql);
      if (index) {
        const [, table, name, column] = index;
        assert.ok(columns.get(table).has(column), 'an index is added only after its legacy column has been migrated');
        assert.ok(!indexes.get(table).has(name), 'migration must not add an existing index');
        indexes.get(table).set(name, { columns: [column], unique: true });
        return [{}];
      }
      throw new Error(`Unexpected or destructive migration statement: ${sql}`);
    }
  };
  const pool = { pool: { on() {} }, getConnection: async () => connection, end: async () => {} };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/db.js'), 'utf8'), {
    module,
    require(name) {
      if (name === 'mysql2/promise') return { createPool: () => pool };
      if (name === './logger') return { info() {}, warn() {} };
      throw new Error(`Unexpected database module: ${name}`);
    }
  }, { filename: 'src/db.js' });
  return { db: module.exports, columns, indexes, records, statements, get releases() { return releases; } };
}

test('older restored schemas gain current columns and issuance table without replacing records', async () => {
  const f = legacyDatabase();
  const previousRecords = JSON.parse(JSON.stringify(f.records));
  await f.db.connect({ host: 'localhost', port: 3306, user: 'fixture', password: 'fixture', database: 'fixture' });
  await f.db.initializeSchema();

  for (const name of ['custom_slug', 'byte_size']) assert.ok(f.columns.get('images').has(name));
  for (const name of ['consumed_at', 'last_used_at', 'expires_at', 'revoked_at']) assert.ok(f.columns.get('tokens').has(name));
  assert.deepEqual(f.indexes.get('images').get('uq_images_custom_slug'), { columns: ['custom_slug'], unique: true }, 'restored legacy schemas enforce the same custom URL uniqueness as new databases');
  assert.ok(f.columns.has('code_requests'));
  assert.ok(f.columns.get('code_requests').has('request_id'));
  assert.deepEqual(f.records.images, previousRecords.images);
  assert.deepEqual(f.records.tokens, previousRecords.tokens);
  assert.deepEqual(f.records.code_requests, []);
  assert.equal(f.releases, 2, 'connection check and schema migration both release their connections');

  const firstAlterCount = f.statements.filter(item => item.sql.startsWith('ALTER TABLE')).length;
  assert.equal(firstAlterCount, 7, 'six missing columns and the missing unique custom slug index are added');
  await f.db.initializeSchema();
  assert.equal(f.statements.filter(item => item.sql.startsWith('ALTER TABLE')).length, firstAlterCount, 'restarting after a restore does not reapply column or index migrations');
  assert.deepEqual(f.records.images, previousRecords.images);
  assert.deepEqual(f.records.tokens, previousRecords.tokens);
  assert.equal(f.releases, 3);
  await f.db.close();
});
