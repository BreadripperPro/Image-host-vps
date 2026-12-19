'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { archiveName, isDataArchive, validateArchiveEntries, nextDailyTime } = require('../src/backup');

test('backup names are timestamped ZIP files that match retention filtering', () => {
  const date = new Date(2026, 11, 2, 3, 4, 5, 6);
  const name = archiveName(date);
  assert.match(name, /^imagehost-data-\d{8}-\d{8}T\d{9}Z\.zip$/);
  assert.equal(isDataArchive(name), true);
  assert.equal(isDataArchive('other-data-20261202.zip'), false);
});

test('restore accepts only the expected SQL, config and flat stored image entries', () => {
  assert.doesNotThrow(() => validateArchiveEntries([
    'database.sql', 'config.json', 'images/', 'images/0123456789abcdef.png'
  ]));
  assert.doesNotThrow(() => validateArchiveEntries(['database.sql', 'config.json', 'images/']));
  for (const entry of [
    ['database.sql', 'config.json', 'images/', '../outside.txt'],
    ['database.sql', 'config.json', 'images/', 'images/../../outside.txt'],
    ['database.sql', 'config.json', 'images/', 'images/subdir/0123456789abcdef.png'],
    ['database.sql', 'database.sql', 'config.json', 'images/']
  ]) {
    assert.throws(() => validateArchiveEntries(entry), /backup|entry|duplicate/i);
  }
});

test('daily backup time schedules on the next local calendar day', () => {
  const after = new Date(2026, 11, 2, 3, 1, 0, 0);
  const next = nextDailyTime('03:00', after);
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getMonth(), 11);
  assert.equal(next.getDate(), 3);
  assert.equal(next.getHours(), 3);
  assert.equal(next.getMinutes(), 0);
});

test('restore command restores config by default and supports keeping current settings', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'backup.js'), 'utf8');
  for (const keepConfig of [false, true]) {
    const calls = [];
    const messages = [];
    const fakeProcess = { argv: ['node', 'backup.js', 'restore', '/private/old-backup.zip', ...(keepConfig ? ['--keep-config'] : [])] };
    await vm.runInNewContext(source, {
      process: fakeProcess,
      console: { log: message => messages.push(message), error: message => messages.push(message) },
      require(name) {
        if (name === '../src/config') return { load: () => ({ configPath: '/opt/imagehost/config.json' }) };
        if (name === '../src/backup') return {
          async restoreBackup(config, archive, options) {
            calls.push({ archive, restoreConfig: options.restoreConfig });
            return { images: 1, configRestored: options.restoreConfig };
          }
        };
        throw new Error(`Unexpected dependency: ${name}`);
      }
    });
    assert.equal(fakeProcess.exitCode, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].archive, '/private/old-backup.zip');
    assert.equal(calls[0].restoreConfig, !keepConfig);
    assert.ok(messages.some(message => message.includes(keepConfig ? 'Current config.json was kept' : 'Saved config.json restored')));
    assert.ok(messages.some(message => /Restart/.test(message)));
  }
});
