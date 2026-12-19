'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');
const { test } = require('node:test');
const configLoader = require('../src/config');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/backup.js'), 'utf8');

function walk(directory, prefix = '') {
  const entries = [];
  for (const name of fs.readdirSync(directory).sort()) {
    const full = path.join(directory, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    if (fs.statSync(full).isDirectory()) {
      entries.push({ name: `${relative}/`, directory: true });
      entries.push(...walk(full, relative));
    } else {
      entries.push({ name: relative, directory: false, content: fs.readFileSync(full).toString('base64') });
    }
  }
  return entries;
}

function makeSpawn({ failDump = false, failZip = false, failImport = false, importSink = [], importLifecycle = [], commandSink = [], chownCalls = [] } = {}) {
  return function spawn(command, args, options = {}) {
    commandSink.push(command);
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    let closed = false;
    child.kill = () => {
      setImmediate(() => {
        if (closed) return;
        closed = true;
        child.stdout.destroy();
        child.stderr.end();
        if (command === 'mariadb' || command === 'mysql') importLifecycle.push('cli-close');
        child.emit('close', 137);
      });
      return true;
    };
    child.unref = () => {};
    const finish = (code = 0) => {
      if (closed) return;
      closed = true;
      child.stderr.end();
      child.stdout.end();
      child.emit('close', code);
    };

    setImmediate(async () => {
      try {
        if (command === 'mariadb-dump' || command === 'mysqldump') {
          if (failDump) {
            child.stderr.write('simulated dump failure');
            finish(2);
            return;
          }
          const output = options.stdio[1];
          if (typeof output === 'number') fs.writeSync(output, '-- simulated sql dump\n');
          else output.write('-- simulated sql dump\n');
          finish();
          return;
        }
        if (command === 'zip') {
          if (failZip) {
            const error = new Error('spawn zip ENOENT');
            error.code = 'ENOENT';
            child.emit('error', error);
            return;
          }
          const archive = path.resolve(options.cwd, args[3]);
          const payload = JSON.stringify({ entries: walk(options.cwd).filter((entry) =>
            ['database.sql', 'config.json', 'images/'].includes(entry.name) || entry.name.startsWith('images/')) });
          await fsp.writeFile(archive, payload, { flag: 'wx', mode: 0o600 });
          finish();
          return;
        }
        if (command === 'chown') {
          chownCalls.push(args);
          finish();
          return;
        }
        if (command === 'unzip' && args[0] === '-Z1') {
          const payload = JSON.parse(await fsp.readFile(args[1], 'utf8'));
          child.stdout.end(payload.entries.map((entry) => entry.name).join('\n') + '\n');
          child.stdout.once('finish', () => finish());
          return;
        }
        if (command === 'unzip' && args[0] === '-p') {
          const payload = JSON.parse(await fsp.readFile(args[1], 'utf8'));
          const entry = payload.entries.find((item) => item.name === args[2]);
          if (!entry || entry.directory) throw new Error(`missing regular member ${args[2]}`);
          child.stdout.once('end', () => finish());
          child.stdout.end(Buffer.from(entry.content, 'base64'));
          return;
        }
        if (command === 'mariadb' || command === 'mysql') {
          const chunks = [];
          child.stdin.on('data', (chunk) => chunks.push(chunk));
          child.stdin.once('finish', () => {
            importSink.push({ args, sql: Buffer.concat(chunks).toString('utf8') });
            if (failImport) {
              child.stderr.write('simulated import failure');
              finish(2);
              return;
            }
            finish();
          });
          return;
        }
        const error = new Error(`unexpected command ${command}`);
        error.code = 'ENOENT';
        child.emit('error', error);
      } catch (error) {
        child.stderr.write(error.message);
        finish(1);
      }
    });
    return child;
  };
}

function loadBackup({ failDump = false, failZip = false, failImport = false, failImportRead = false, importSink = [], importLifecycle = [], commandSink = [], uid = 1000, promises = {}, globals = {} } = {}) {
  const module = { exports: {} };
  const chownCalls = [];
  const spawn = makeSpawn({ failDump, failZip, failImport, importSink, importLifecycle, commandSink, chownCalls });
  const filesystem = { ...fs, promises: { ...fsp, ...promises } };
  if (failImportRead) filesystem.createReadStream = () => {
    const stream = new PassThrough();
    setImmediate(() => stream.destroy(new Error('simulated SQL read failure')));
    return stream;
  };
  vm.runInNewContext(SOURCE, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'fs') return filesystem;
      if (name === './config') return configLoader;
      if (name === 'os') return os;
      if (name === 'path') return path;
      if (name === 'child_process') return { spawn };
      throw new Error(`unexpected module ${name}`);
    },
    Buffer,
    Promise,
    Set,
    String,
    Number,
    Date,
    Error,
    Math,
    RegExp,
    JSON,
    setTimeout,
    clearTimeout,
    process: { platform: 'linux', getuid: () => uid, getgid: () => uid },
    ...globals
  }, { filename: 'src/backup.js' });
  return { ...module.exports, chownCalls };
}

async function fixture(t, { failDump = false } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'imagehost-backup-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const uploadsDir = path.join(root, 'uploads');
  const backupDir = path.join(root, 'backups');
  await fsp.mkdir(uploadsDir);
  await fsp.mkdir(backupDir);
  const rawConfig = {
    database: { host: 'localhost', port: 3306, user: 'host', password: 'secret', database: 'imagehost' },
    domain: 'https://images.fixture.test', host: '127.0.0.1', port: 3000,
    uploadsDir,
    backup: { enabled: true, directory: backupDir, retentionCount: 2, dailyAt: '03:00' },
    maxFileSizeMb: 25,
    rateLimits: { windowMinutes: 15, uploadRequestsPerWindow: 60, managementLoginRequestsPerWindow: 10 },
    marker: 'saved config'
  };
  const configPath = path.join(root, 'config.json');
  const savedText = JSON.stringify(rawConfig, null, 2) + '\n';
  await fsp.writeFile(configPath, savedText);
  return {
    root,
    uploadsDir,
    backupDir,
    configPath,
    rawConfig,
    savedText,
    config: configLoader.fromObject(rawConfig, { rootDir: root, configPath }),
    backup: loadBackup({ failDump })
  };
}

async function replaceArchiveConfig(archive, value) {
  const payload = JSON.parse(await fsp.readFile(archive, 'utf8'));
  payload.entries.find((entry) => entry.name === 'config.json').content = Buffer.from(value).toString('base64');
  await fsp.writeFile(archive, JSON.stringify(payload));
}

test('creation packages only SQL, config and stored images, and prunes only old backup ZIPs', async (t) => {
  const f = await fixture(t);
  await fsp.writeFile(path.join(f.uploadsDir, '0123456789abcdef.png'), 'png bytes');
  await fsp.writeFile(path.join(f.uploadsDir, 'README.txt'), 'metadata to exclude');
  await fsp.writeFile(path.join(f.backupDir, 'unrelated.zip'), 'leave alone');
  await fsp.writeFile(path.join(f.backupDir, 'imagehost-data-20200101-20200101T000000000Z.zip'), 'old one');
  await fsp.writeFile(path.join(f.backupDir, 'imagehost-data-20200102-20200102T000000000Z.zip'), 'old two');
  const result = await f.backup.createBackup(f.config);

  assert.equal(result.images, 1);
  assert.equal(path.extname(result.file), '.zip');
  const payload = JSON.parse(await fsp.readFile(result.file, 'utf8'));
  const names = payload.entries.map((entry) => entry.name);
  assert.deepEqual(names, ['config.json', 'database.sql', 'images/', 'images/0123456789abcdef.png']);
  assert.equal(Buffer.from(payload.entries.find((entry) => entry.name === 'database.sql').content, 'base64').toString(), '-- simulated sql dump\n');
  assert.equal(Buffer.from(payload.entries.find((entry) => entry.name === 'config.json').content, 'base64').toString(), await fsp.readFile(f.configPath, 'utf8'));
  const remaining = (await fsp.readdir(f.backupDir)).sort();
  assert.ok(remaining.includes('unrelated.zip'));
  assert.equal(remaining.filter((name) => f.backup.isDataArchive(name)).length, 2);
  assert.equal(remaining.some((name) => name.endsWith('.partial')), false);
  assert.equal(remaining.some((name) => name.startsWith('.imagehost-backup-')), false);
});

test('backup pauses only while copying its snapshot and resumes before archive compression', async (t) => {
  const f = await fixture(t);
  const image = path.join(f.uploadsDir, '0123456789abcdef.png');
  await fsp.writeFile(image, 'snapshot image');
  const lifecycle = [];
  const backup = loadBackup({ commandSink: lifecycle });
  const result = await backup.createBackup(f.config, {
    beforeSnapshot: async () => { lifecycle.push('pause'); },
    afterSnapshot: async () => {
      lifecycle.push('resume');
      await fsp.writeFile(image, 'newer image after snapshot');
      await fsp.writeFile(f.configPath, JSON.stringify({ ...f.rawConfig, marker: 'newer settings' }));
    }
  });
  assert.deepEqual(lifecycle, ['pause', 'mariadb-dump', 'resume', 'zip']);
  const payload = JSON.parse(await fsp.readFile(result.file, 'utf8'));
  const imageEntry = payload.entries.find(entry => entry.name === 'images/0123456789abcdef.png');
  const configEntry = payload.entries.find(entry => entry.name === 'config.json');
  assert.equal(Buffer.from(imageEntry.content, 'base64').toString(), 'snapshot image');
  assert.equal(Buffer.from(configEntry.content, 'base64').toString(), f.savedText);
});

test('backup releases the snapshot pause after a pause-hook or snapshot failure', async (t) => {
  for (const failBefore of [true, false]) {
    await t.test(failBefore ? 'pause hook fails' : 'database dump fails', async (t) => {
      const f = await fixture(t);
      const lifecycle = [];
      const backup = loadBackup({ failDump: !failBefore, commandSink: lifecycle });
      await assert.rejects(backup.createBackup(f.config, {
        beforeSnapshot: async () => {
          lifecycle.push('pause');
          if (failBefore) throw new Error('pause preparation failed');
        },
        afterSnapshot: async () => { lifecycle.push('resume'); }
      }), failBefore ? /pause preparation failed/ : /dump failure/);
      assert.equal(lifecycle[0], 'pause');
      assert.equal(lifecycle.at(-1), 'resume');
      assert.equal(lifecycle.includes('zip'), false);
      assert.deepEqual(await fsp.readdir(f.backupDir), []);
      // A failed snapshot cannot leak the archive-operation lock.
      if (failBefore) await backup.createBackup(f.config);
      else await assert.rejects(backup.createBackup(f.config), /dump failure/);
    });
  }
});

test('a rejected concurrent backup cannot run hooks or resume another snapshot', async (t) => {
  const f = await fixture(t);
  let entered;
  let resume;
  const paused = new Promise(resolve => { entered = resolve; });
  const release = new Promise(resolve => { resume = resolve; });
  const lifecycle = [];
  const backup = loadBackup();
  const first = backup.createBackup(f.config, {
    beforeSnapshot: async () => { lifecycle.push('pause'); entered(); await release; },
    afterSnapshot: async () => { lifecycle.push('resume'); }
  });
  await paused;
  await assert.rejects(backup.createBackup(f.config, {
    beforeSnapshot: () => lifecycle.push('incorrect pause'),
    afterSnapshot: () => lifecycle.push('incorrect resume')
  }), /already running/);
  assert.deepEqual(lifecycle, ['pause']);
  resume();
  await first;
  assert.deepEqual(lifecycle, ['pause', 'resume']);
});

test('daily and catch-up backups both use the injected service snapshot callback', async (t) => {
  const f = await fixture(t);
  const now = new Date(2026, 11, 2, 12, 0, 0).getTime();
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const timers = [];
  const commands = [];
  const backup = loadBackup({
    commandSink: commands,
    globals: {
      Date: FixedDate,
      setTimeout: callback => { timers.push(callback); return { unref() {} }; },
      clearTimeout() {}
    }
  });
  let completeStartup;
  const startup = new Promise(resolve => { completeStartup = resolve; });
  let snapshots = 0;
  const stop = backup.scheduleDaily(f.config, { info() {}, error(message) { throw new Error(message); } }, async () => {
    snapshots++;
    completeStartup();
    return { file: 'managed-backup.zip', images: 0 };
  });
  await startup;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshots, 1, 'a missed backup after startup uses the service callback');
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.equal(snapshots, 2, 'the daily timer uses the same callback');
  assert.deepEqual(commands, [], 'the scheduler does not bypass the callback with a direct unpaused dump');
  stop();
});

test('failed database dump leaves previous backups untouched and removes temporary artifacts', async (t) => {
  const f = await fixture(t, { failDump: true });
  const old = path.join(f.backupDir, 'imagehost-data-20200101-20200101T000000000Z.zip');
  await fsp.writeFile(old, 'keep old data');
  await assert.rejects(f.backup.createBackup(f.config), /dump failure/i);
  assert.equal(await fsp.readFile(old, 'utf8'), 'keep old data');
  const remaining = await fsp.readdir(f.backupDir);
  assert.deepEqual(remaining, [path.basename(old)]);
});

test('missing zip utility reports the install command and leaves no partial backup', async (t) => {
  const f = await fixture(t);
  const backup = loadBackup({ failZip: true });
  await assert.rejects(backup.createBackup(f.config), (error) => {
    assert.equal(error.code, 'BACKUP_COMMAND_MISSING');
    assert.match(error.message, /apt-get update && apt-get install -y zip unzip/);
    return true;
  });
  assert.deepEqual(await fsp.readdir(f.backupDir), []);
});

test('root-run backups remain accessible to the imagehost service account', async (t) => {
  const f = await fixture(t);
  const backup = loadBackup({ uid: 0 });
  const result = await backup.createBackup(f.config);
  assert.equal(backup.chownCalls.length, 2);
  assert.equal(backup.chownCalls[0][0], 'imagehost:imagehost');
  assert.equal(backup.chownCalls[0][1], f.backupDir);
  assert.equal(backup.chownCalls[1][0], 'imagehost:imagehost');
  assert.equal(backup.chownCalls[1][1], `${result.file}.partial`);
});

test('restore imports SQL and images and writes saved config without changing file ownership or mode', async (t) => {
  const f = await fixture(t);
  await fsp.writeFile(path.join(f.uploadsDir, 'aaaaaaaaaaaaaaaa.jpg'), 'current stale image');
  await fsp.writeFile(path.join(f.uploadsDir, 'README.txt'), 'keep this');
  await fsp.writeFile(path.join(f.uploadsDir, 'notes.bin'), 'keep this too');
  const made = await f.backup.createBackup(f.config);
  await fsp.writeFile(f.configPath, JSON.stringify({ ...f.rawConfig, marker: 'current config with a longer marker to check truncation', maxFileSizeMb: 50 }));
  const previousStat = await fsp.stat(f.configPath);
  // A restored image in this scenario differs from today's file set.
  const archiveData = JSON.parse(await fsp.readFile(made.file, 'utf8'));
  archiveData.entries.push({ name: 'images/bbbbbbbbbbbbbbbb.jpg', directory: false, content: Buffer.from('restored jpg').toString('base64') });
  await fsp.writeFile(made.file, JSON.stringify(archiveData));
  await fsp.unlink(path.join(f.uploadsDir, 'aaaaaaaaaaaaaaaa.jpg'));
  await fsp.writeFile(path.join(f.uploadsDir, 'cccccccccccccccc.png'), 'newer stale image');

  const importSink = [];
  const backup = loadBackup({ importSink });
  const result = await backup.restoreBackup(f.config, made.file);
  assert.equal(result.images, 2);
  assert.equal(result.configRestored, true);
  assert.equal(result.restartRequired, true);
  assert.equal(importSink.length, 1);
  assert.match(importSink[0].sql, /simulated sql dump/);
  assert.ok(importSink[0].args.includes('imagehost'));
  assert.ok(importSink[0].args.includes('--binary-mode'), 'uploaded SQL cannot run mysql client shell/source commands');
  assert.ok(importSink[0].args.includes('--local-infile=0'), 'uploaded SQL cannot read arbitrary client files with LOCAL INFILE');
  assert.equal(importSink[0].args.at(-2), '--', 'database names cannot introduce client command-line options');
  assert.equal(await fsp.readFile(path.join(f.uploadsDir, 'cccccccccccccccc.png')).catch((e) => e.code), 'ENOENT');
  assert.equal(await fsp.readFile(path.join(f.uploadsDir, 'aaaaaaaaaaaaaaaa.jpg'), 'utf8'), 'current stale image');
  assert.equal(await fsp.readFile(path.join(f.uploadsDir, 'bbbbbbbbbbbbbbbb.jpg'), 'utf8'), 'restored jpg');
  assert.equal(await fsp.readFile(path.join(f.uploadsDir, 'README.txt'), 'utf8'), 'keep this');
  assert.equal(await fsp.readFile(path.join(f.uploadsDir, 'notes.bin'), 'utf8'), 'keep this too');
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), f.savedText);
  const restoredStat = await fsp.stat(f.configPath);
  assert.equal(restoredStat.ino, previousStat.ino, 'the existing config file is written in place');
  assert.equal(restoredStat.uid, previousStat.uid);
  assert.equal(restoredStat.gid, previousStat.gid);
  assert.equal(restoredStat.mode, previousStat.mode);
});

test('restore accepts a saved config with a UTF-8 BOM and restores its settings', async (t) => {
  const f = await fixture(t);
  const saved = '\uFEFF' + f.savedText;
  await fsp.writeFile(f.configPath, saved);
  const made = await f.backup.createBackup(f.config);
  await fsp.writeFile(f.configPath, JSON.stringify({ ...f.rawConfig, rateLimits: { windowMinutes: 30, uploadRequestsPerWindow: 120, managementLoginRequestsPerWindow: 20 } }));

  const result = await f.backup.restoreBackup(f.config, made.file);
  assert.equal(result.configRestored, true);
  assert.deepEqual(JSON.parse(await fsp.readFile(f.configPath, 'utf8')), f.rawConfig);
  assert.equal(result.savedConfig.rateLimits.windowMinutes, 15);
});

test('config restore keeps the current entire database section and listener ports while restoring other saved settings', async (t) => {
  const f = await fixture(t);
  const made = await f.backup.createBackup(f.config);
  const savedConfig = {
    ...f.rawConfig,
    nginx: { httpPort: 80, httpsPort: 443, sslCertificate: '/saved/cert.pem', sslCertificateKey: '/saved/key.pem' }
  };
  await replaceArchiveConfig(made.file, JSON.stringify(savedConfig));
  const current = {
    ...f.rawConfig,
    database: {
      host: 'current-db.internal', port: 3307, database: 'current_imagehost',
      user: 'current-user', password: 'current-secret', connectionLimit: 37,
      connectTimeout: 4321, customDatabaseSetting: { keep: true }
    },
    port: 4321,
    nginx: { httpPort: 8088, httpsPort: 8443, sslCertificate: '/current/cert.pem', sslCertificateKey: '/current/key.pem' },
    marker: 'current settings', maxFileSizeMb: 50
  };
  await fsp.writeFile(f.configPath, '\uFEFF' + JSON.stringify(current));
  const config = configLoader.fromObject(current, { rootDir: f.root, configPath: f.configPath });
  const importSink = [];
  const backup = loadBackup({ importSink });

  const result = await backup.restoreBackup(config, made.file);
  const restored = JSON.parse(await fsp.readFile(f.configPath, 'utf8'));
  assert.equal(result.configRestored, true);
  assert.equal(result.restartRequired, true);
  assert.equal(importSink.length, 1);
  assert.equal(importSink[0].args.at(-1), current.database.database, 'SQL imports into the current database');
  assert.deepEqual(restored.database, current.database, 'all current DB settings, including optional and unknown fields, survive');
  assert.equal(restored.port, current.port);
  assert.deepEqual(restored.nginx, { ...savedConfig.nginx, httpPort: current.nginx.httpPort, httpsPort: current.nginx.httpsPort });
  assert.equal(restored.marker, savedConfig.marker);
  assert.equal(restored.maxFileSizeMb, savedConfig.maxFileSizeMb);
  assert.equal(configLoader.fromObject(restored, { rootDir: f.root, configPath: f.configPath }).database.password, current.database.password);
});

test('config restore preserves omitted and null port settings instead of taking archived ports', async (t) => {
  for (const explicitNull of [false, true]) {
    await t.test(explicitNull ? 'explicit null uses defaults' : 'omitted settings use defaults', async (t) => {
      const f = await fixture(t);
      const made = await f.backup.createBackup(f.config);
      const savedConfig = {
        ...f.rawConfig, port: 5555,
        nginx: { httpPort: 8080, httpsPort: 8443, sslCertificate: '/saved/cert.pem', sslCertificateKey: '/saved/key.pem' }
      };
      await replaceArchiveConfig(made.file, JSON.stringify(savedConfig));
      const current = { ...f.rawConfig, database: { ...f.rawConfig.database } };
      delete current.database.port;
      delete current.port;
      if (explicitNull) {
        current.port = null;
        current.nginx = { httpPort: null, httpsPort: null };
      }
      await fsp.writeFile(f.configPath, JSON.stringify(current));
      const config = configLoader.fromObject(current, { rootDir: f.root, configPath: f.configPath });

      await f.backup.restoreBackup(config, made.file);
      const restored = JSON.parse(await fsp.readFile(f.configPath, 'utf8'));
      assert.deepEqual(restored.database, current.database);
      assert.equal(Object.hasOwn(restored.database, 'port'), false, 'an omitted DB port remains omitted');
      assert.equal(Object.hasOwn(restored, 'port'), explicitNull);
      assert.equal(Object.hasOwn(restored.nginx, 'httpPort'), explicitNull);
      assert.equal(Object.hasOwn(restored.nginx, 'httpsPort'), explicitNull);
      if (explicitNull) {
        assert.equal(restored.port, null);
        assert.equal(restored.nginx.httpPort, null);
        assert.equal(restored.nginx.httpsPort, null);
      }
      assert.equal(configLoader.resolvePort(restored.port).port, 3000);
      assert.equal(restored.nginx.httpPort ?? 80, 80);
      assert.equal(restored.nginx.httpsPort ?? 443, 443);
      assert.equal(restored.nginx.sslCertificate, savedConfig.nginx.sslCertificate);
      assert.equal(restored.nginx.sslCertificateKey, savedConfig.nginx.sslCertificateKey);
    });
  }
});

test('config restore preserves deployment trust settings, generator credentials and backup location', async (t) => {
  const f = await fixture(t);
  const made = await f.backup.createBackup(f.config);
  const current = {
    ...f.rawConfig, trustProxy: true, phpMyAdminEnabled: false,
    codeGenerator: { enabled: true, sharedSecret: 'a'.repeat(64) },
    backup: { ...f.rawConfig.backup, directory: 'private-snapshots' }
  };
  await fsp.writeFile(f.configPath, JSON.stringify(current));
  const config = configLoader.fromObject(current, { rootDir: f.root, configPath: f.configPath });
  const saved = {
    ...f.rawConfig, host: '0.0.0.0', trustProxy: false, phpMyAdminEnabled: true,
    codeGenerator: { enabled: false, sharedSecret: 'b'.repeat(64) },
    backup: { directory: 'other-backups', retentionCount: 9 }
  };
  await replaceArchiveConfig(made.file, JSON.stringify(saved));
  await f.backup.restoreBackup(config, made.file);
  const restored = JSON.parse(await fsp.readFile(f.configPath, 'utf8'));
  for (const key of ['host', 'trustProxy', 'phpMyAdminEnabled', 'codeGenerator']) assert.deepEqual(restored[key], current[key]);
  assert.equal(restored.backup.directory, 'private-snapshots');
  assert.equal(restored.backup.retentionCount, 9);
  delete saved.backup;
  delete saved.codeGenerator;
  await replaceArchiveConfig(made.file, JSON.stringify(saved));
  await f.backup.restoreBackup(config, made.file);
  const legacy = JSON.parse(await fsp.readFile(f.configPath, 'utf8'));
  assert.equal(legacy.backup.directory, 'private-snapshots');
  assert.deepEqual(legacy.codeGenerator, current.codeGenerator);
});

test('data-only restore leaves the current config in place when requested explicitly', async (t) => {
  const f = await fixture(t);
  const made = await f.backup.createBackup(f.config);
  const current = JSON.stringify({ ...f.rawConfig, marker: 'keep current settings', maxFileSizeMb: 75 });
  await replaceArchiveConfig(made.file, '{invalid settings that must not be used');
  await fsp.writeFile(f.configPath, current);
  const importSink = [];
  const backup = loadBackup({ importSink });

  const result = await backup.restoreBackup(f.config, made.file, { restoreConfig: false });
  assert.equal(result.configRestored, false);
  assert.equal(result.restartRequired, false);
  assert.equal(importSink.length, 1);
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), current);
});

test('legacy ZIPs without config restore their data while preserving current settings', async (t) => {
  const f = await fixture(t);
  const image = path.join(f.uploadsDir, '0123456789abcdef.png');
  await fsp.writeFile(image, 'legacy image');
  const made = await f.backup.createBackup(f.config);
  const archiveData = JSON.parse(await fsp.readFile(made.file, 'utf8'));
  archiveData.entries = archiveData.entries.filter((entry) => entry.name !== 'config.json');
  await fsp.writeFile(made.file, JSON.stringify(archiveData));
  const current = JSON.stringify({ ...f.rawConfig, marker: 'newer application settings', maxFileSizeMb: 75 });
  await fsp.writeFile(f.configPath, current);
  await fsp.writeFile(image, 'newer image');
  const importSink = [];
  const backup = loadBackup({
    importSink,
    promises: {
      open: async (file, ...args) => {
        assert.notEqual(file, f.configPath, 'a data-only legacy backup never opens the current config for writing');
        return fsp.open(file, ...args);
      }
    }
  });

  const result = await backup.restoreBackup(f.config, made.file);
  assert.equal(result.legacyConfigMissing, true);
  assert.equal(result.savedConfig, undefined);
  assert.equal(result.configRestored, false);
  assert.equal(result.restartRequired, false);
  assert.equal(importSink.length, 1);
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), current);
  assert.equal(await fsp.readFile(image, 'utf8'), 'legacy image');
});

test('older saved configs preserve current connection settings and acquire defaults for newer application settings', async (t) => {
  const f = await fixture(t);
  const made = await f.backup.createBackup(f.config);
  const olderConfig = {
    database: f.rawConfig.database,
    domain: f.rawConfig.domain,
    uploadsDir: f.rawConfig.uploadsDir,
    maxFileSizeMb: 10,
    marker: 'config from an older release'
  };
  const olderText = JSON.stringify(olderConfig, null, 2) + '\n';
  await replaceArchiveConfig(made.file, olderText);
  const importSink = [];
  const backup = loadBackup({ importSink });

  const result = await backup.restoreBackup(f.config, made.file);
  assert.equal(result.legacyConfigMissing, false);
  assert.equal(result.configRestored, true);
  assert.equal(result.restartRequired, true);
  assert.equal(importSink.length, 1);
  const restored = JSON.parse(await fsp.readFile(f.configPath, 'utf8'));
  assert.deepEqual(restored, { ...olderConfig, database: f.rawConfig.database, port: f.rawConfig.port, host: f.rawConfig.host }, 'new optional settings are left absent while current DB and listener settings survive');
  const loaded = configLoader.fromObject(restored, { rootDir: f.root, configPath: f.configPath });
  assert.equal(loaded.maxFileSizeBytes, 10 * 1024 * 1024);
  assert.equal(loaded.host, '127.0.0.1');
  assert.equal(loaded.backup.enabled, true);
  assert.equal(loaded.backup.retentionCount, 10);
  assert.equal(loaded.backup.directory, f.backupDir);
  assert.equal(loaded.backup.maxRestoreEntrySizeBytes, 2048 * 1024 * 1024);
  assert.equal(loaded.backup.maxRestoreTotalSizeBytes, 4096 * 1024 * 1024);
  assert.equal(loaded.rateLimits.windowMinutes, 15);
  assert.equal(loaded.rateLimits.uploadRequestsPerWindow, 60);
  assert.equal(loaded.rateLimits.managementLoginRequestsPerWindow, 10);
  assert.equal(loaded.codeGenerator.enabled, false);
});

test('invalid or incompatible saved configs fail before hooks, import, or image changes', async (t) => {
  for (const [name, change, expected] of [
    ['malformed JSON', () => '{"private":"do-not-expose",', /not valid JSON/],
    ['invalid setting', (raw) => JSON.stringify({ ...raw, rateLimits: { windowMinutes: 0 } }), /rateLimits/],
    ['non-object config', () => '[]', /config.*object|invalid/i],
    ['image directory', (raw) => JSON.stringify({ ...raw, uploadsDir: path.join(path.dirname(raw.uploadsDir), 'other-images') }), /different uploadsDir/]
  ]) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      const stored = path.join(f.uploadsDir, '0123456789abcdef.png');
      await fsp.writeFile(stored, 'keep image');
      const made = await f.backup.createBackup(f.config);
      await replaceArchiveConfig(made.file, change(f.rawConfig));
      const importSink = [];
      const hooks = [];
      const backup = loadBackup({ importSink });

      await assert.rejects(backup.restoreBackup(f.config, made.file, {
        beforeImport: () => hooks.push('before'), afterRestore: () => hooks.push('after')
      }), (error) => {
        assert.equal(error.code, 'INVALID_BACKUP_CONFIG');
        assert.match(error.message, expected);
        assert.ok(!error.message.includes('do-not-expose'));
        return true;
      });
      assert.deepEqual(importSink, []);
      assert.deepEqual(hooks, []);
      assert.equal(await fsp.readFile(stored, 'utf8'), 'keep image');
      assert.equal(await fsp.readFile(f.configPath, 'utf8'), f.savedText);
    });
  }
});

test('config write permission failures are reported before modifying the database or images', async (t) => {
  const f = await fixture(t);
  const made = await f.backup.createBackup(f.config);
  const importSink = [];
  const hooks = [];
  const backup = loadBackup({
    importSink,
    promises: {
      open: async (file, ...args) => {
        if (file === f.configPath) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return fsp.open(file, ...args);
      }
    }
  });

  await assert.rejects(backup.restoreBackup(f.config, made.file, {
    beforeImport: () => hooks.push('before'), afterRestore: () => hooks.push('after')
  }), (error) => {
    assert.equal(error.code, 'BACKUP_CONFIG_NOT_WRITABLE');
    assert.match(error.message, /deployment permissions/);
    return true;
  });
  assert.deepEqual(importSink, []);
  assert.deepEqual(hooks, []);
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), f.savedText);
});

test('config restore requires a restart when on-disk database settings differ from the active connection', async (t) => {
  const f = await fixture(t);
  const image = path.join(f.uploadsDir, '0123456789abcdef.png');
  await fsp.writeFile(image, 'keep current image');
  const made = await f.backup.createBackup(f.config);
  const currentText = JSON.stringify({
    ...f.rawConfig,
    database: { ...f.rawConfig.database, database: 'database_after_restart', password: 'new-secret' }
  });
  await fsp.writeFile(f.configPath, currentText);
  const importSink = [];
  const hooks = [];
  const backup = loadBackup({ importSink });

  await assert.rejects(backup.restoreBackup(f.config, made.file, {
    beforeImport: () => hooks.push('before'), afterRestore: () => hooks.push('after')
  }), (error) => {
    assert.equal(error.code, 'INVALID_BACKUP_CONFIG');
    assert.match(error.message, /restart/i);
    assert.ok(!error.message.includes('new-secret'));
    return true;
  });
  assert.deepEqual(importSink, []);
  assert.deepEqual(hooks, []);
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), currentText);
  assert.equal(await fsp.readFile(image, 'utf8'), 'keep current image');
});

test('a failed database import leaves current config and images untouched and runs recovery hooks', async (t) => {
  const f = await fixture(t);
  const stored = path.join(f.uploadsDir, '0123456789abcdef.png');
  await fsp.writeFile(stored, 'backup image');
  const made = await f.backup.createBackup(f.config);
  const current = JSON.stringify({ ...f.rawConfig, marker: 'current settings' });
  await fsp.writeFile(f.configPath, current);
  await fsp.writeFile(stored, 'current image');
  const importSink = [];
  const hooks = [];
  const backup = loadBackup({ failImport: true, importSink });

  await assert.rejects(backup.restoreBackup(f.config, made.file, {
    beforeImport: () => hooks.push('before'), afterRestore: (result) => hooks.push({ ...result })
  }), /simulated import failure/);
  assert.equal(importSink.length, 1);
  assert.deepEqual(hooks, ['before', { restored: false, configRestored: false }]);
  assert.equal(await fsp.readFile(f.configPath, 'utf8'), current);
  assert.equal(await fsp.readFile(stored, 'utf8'), 'current image');
});

test('SQL input read failures reject restore without uncaught stream errors or image changes', async (t) => {
  const f = await fixture(t);
  const image = path.join(f.uploadsDir, '0123456789abcdef.png');
  await fsp.writeFile(image, 'backup image');
  const made = await f.backup.createBackup(f.config);
  await fsp.writeFile(image, 'current image');
  const importLifecycle = [];
  const backup = loadBackup({ failImportRead: true, importLifecycle });
  const hooks = [];
  await assert.rejects(backup.restoreBackup(f.config, made.file, {
    beforeImport: () => hooks.push('before'),
    afterRestore: state => { importLifecycle.push('recovery'); hooks.push({ ...state }); }
  }), /simulated SQL read failure/);
  assert.deepEqual(importLifecycle, ['cli-close', 'recovery'], 'recovery waits until the SQL client can no longer send statements');
  assert.deepEqual(hooks, ['before', { restored: false, configRestored: false }]);
  assert.equal(await fsp.readFile(image, 'utf8'), 'current image');
});

test('restore rejects a malicious ZIP listing before it invokes extraction or database import', async (t) => {
  const f = await fixture(t);
  const badArchive = path.join(f.root, 'bad.zip');
  await fsp.writeFile(badArchive, JSON.stringify({ entries: [
    { name: 'database.sql', content: '' }, { name: 'config.json', content: '' },
    { name: 'images/', directory: true }, { name: '../outside.txt', content: 'bad' }
  ] }));
  const importSink = [];
  const backup = loadBackup({ importSink });
  await assert.rejects(backup.restoreBackup(f.config, badArchive), /unexpected file path/i);
  assert.deepEqual(importSink, []);
  assert.deepEqual(await fsp.readdir(f.uploadsDir), []);
});

test('restore streams members as regular files without materializing ZIP symlinks', async (t) => {
  const f = await fixture(t);
  const archive = path.join(f.root, 'symlink.zip');
  await fsp.writeFile(archive, JSON.stringify({ entries: [
    { name: 'database.sql', content: Buffer.from('-- safe sql').toString('base64') },
    { name: 'config.json', content: Buffer.from(JSON.stringify({ database: { database: 'imagehost' } })).toString('base64') },
    { name: 'images/', directory: true, symlink: true, content: Buffer.from('../../outside').toString('base64') },
    { name: 'images/0123456789abcdef.png', content: Buffer.from('image bytes').toString('base64') }
  ] }));
  const backup = loadBackup();
  await backup.restoreBackup(f.config, archive, { restoreConfig: false });
  const restored = path.join(f.uploadsDir, '0123456789abcdef.png');
  assert.equal((await fsp.lstat(restored)).isFile(), true);
  assert.equal(await fsp.readFile(restored, 'utf8'), 'image bytes');
  assert.equal(await fsp.access(path.join(f.root, 'outside')).then(() => true, () => false), false);
});

test('restore stops extraction when one ZIP member exceeds the configured per-file limit', async (t) => {
  const f = await fixture(t);
  const archive = path.join(f.root, 'too-large-entry.zip');
  await fsp.writeFile(archive, JSON.stringify({ entries: [
    { name: 'database.sql', content: Buffer.from('0123456789').toString('base64') },
    { name: 'config.json', content: Buffer.from(JSON.stringify({ database: { database: 'imagehost' } })).toString('base64') },
    { name: 'images/', directory: true }
  ] }));
  const importSink = [];
  const backup = loadBackup({ importSink });
  f.config.backup.maxRestoreEntrySizeBytes = 8;
  f.config.backup.maxRestoreTotalSizeBytes = 64;

  await assert.rejects(backup.restoreBackup(f.config, archive), /per-file extraction limit/i);
  assert.deepEqual(importSink, []);
  assert.deepEqual(await fsp.readdir(f.uploadsDir), []);
});

test('restore stops extraction when combined ZIP members exceed the configured total limit', async (t) => {
  const f = await fixture(t);
  const archive = path.join(f.root, 'too-large-total.zip');
  const savedConfig = JSON.stringify({ database: { database: 'imagehost' } });
  assert.ok(Buffer.byteLength(savedConfig) < 64);
  await fsp.writeFile(archive, JSON.stringify({ entries: [
    { name: 'database.sql', content: Buffer.from('x'.repeat(40)).toString('base64') },
    { name: 'config.json', content: Buffer.from(savedConfig).toString('base64') },
    { name: 'images/', directory: true }
  ] }));
  const importSink = [];
  const backup = loadBackup({ importSink });
  f.config.backup.maxRestoreEntrySizeBytes = 64;
  f.config.backup.maxRestoreTotalSizeBytes = 64;

  await assert.rejects(backup.restoreBackup(f.config, archive), /total extraction limit/i);
  assert.deepEqual(importSink, []);
  assert.deepEqual(await fsp.readdir(f.uploadsDir), []);
});
