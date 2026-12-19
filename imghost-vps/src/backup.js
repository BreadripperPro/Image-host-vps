'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { fromObject } = require('./config');

const ARCHIVE_PREFIX = 'imagehost-data-';
const STORED_IMAGE_NAME = /^[a-f0-9]{8,64}\.[a-z0-9]{2,5}$/;
// Restore archives are usually at or below the 1 GiB compressed upload limit.
// These fixed 2/4 GiB expanded limits allow substantial compression overhead
// while keeping a hostile or malformed archive from filling the service's /tmp.
const MAX_RESTORE_ENTRY_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RESTORE_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
let activeOperation = null;

function acquireOperation(name) {
  if (activeOperation) throw new Error(`Cannot start ${name}; ${activeOperation} is already running.`);
  activeOperation = name;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeOperation = null;
  };
}

function run(command, args, { cwd, stdout = 'ignore' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', stdout, 'pipe'] });
    const errors = [];
    const output = [];
    let errorBytes = 0;
    let outputBytes = 0;
    child.stderr.on('data', (chunk) => {
      if (errorBytes >= 16 * 1024) return;
      const kept = chunk.subarray(0, 16 * 1024 - errorBytes);
      errors.push(kept);
      errorBytes += kept.length;
    });
    if (stdout === 'pipe') {
      child.stdout.on('data', (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > 64 * 1024 * 1024) {
          child.kill();
          return reject(new Error(`${command} produced too much output.`));
        }
        output.push(chunk);
      });
    }
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) return resolve(stdout === 'pipe' ? Buffer.concat(output).toString('utf8') : '');
      reject(new Error(`${command} exited with code ${code}: ${Buffer.concat(errors).toString('utf8').trim() || 'no details'}`));
    });
  });
}

async function runFirstAvailable(commands, args, options) {
  for (const command of commands) {
    try { return await run(command, args, options); }
    catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  throw new Error(`Required command was not found. Install one of: ${commands.join(', ')}.`);
}

async function runRequired(command, args, options) {
  try { return await run(command, args, options); }
  catch (cause) {
    if (cause.code !== 'ENOENT') throw cause;
    const message = command === 'zip' || command === 'unzip'
      ? 'The ZIP backup tools are missing. Install them with: apt-get update && apt-get install -y zip unzip'
      : `Required system command "${command}" was not found.`;
    const error = new Error(message);
    error.code = 'BACKUP_COMMAND_MISSING';
    error.command = command;
    throw error;
  }
}

function optionValue(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error('Database connection values cannot contain line breaks.');
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function clientOptions(database) {
  return [
    '[client]',
    `host=${optionValue(database.host)}`,
    `port=${optionValue(database.port)}`,
    `user=${optionValue(database.user)}`,
    `password=${optionValue(database.password)}`,
    'default-character-set=utf8mb4',
    ''
  ].join('\n');
}

function formatLocalDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function archiveName(date = new Date()) {
  const day = formatLocalDay(date).replace(/-/g, '');
  const stamp = date.toISOString().replace(/[-:.]/g, '');
  return `${ARCHIVE_PREFIX}${day}-${stamp}.zip`;
}

function isDataArchive(name) {
  return /^imagehost-data-\d{8}-\d{8}T\d{9}Z\.zip$/.test(name);
}

async function ensureOutputDirectory(directory) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Backup output must be a real directory: ${directory}`);
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    await run('chown', ['imagehost:imagehost', directory]);
  }
  await fsp.chmod(directory, 0o700);
}

async function ensureUploadsDirectory(directory) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Uploads path must be a real directory: ${directory}`);
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    await run('chown', ['imagehost:imagehost', directory]);
  }
  await fsp.chmod(directory, 0o700);
}

async function dumpDatabase(config, destination, workDir) {
  const optionFile = path.join(workDir, 'client.cnf');
  await fsp.writeFile(optionFile, clientOptions(config.database), { mode: 0o600, flag: 'wx' });
  const outputFd = await fsp.open(destination, 'wx', 0o600);
  try {
    await runFirstAvailable(['mariadb-dump', 'mysqldump'], [
      `--defaults-extra-file=${optionFile}`,
      '--single-transaction', '--quick', '--hex-blob', '--', config.database.database
    ], { stdout: outputFd.fd });
  } finally {
    await outputFd.close();
  }
}

async function copyImages(sourceDir, destinationDir) {
  await fsp.mkdir(destinationDir, { mode: 0o700 });
  let count = 0;
  for (const name of await fsp.readdir(sourceDir)) {
    if (!STORED_IMAGE_NAME.test(name)) continue;
    const source = path.join(sourceDir, name);
    const stat = await fsp.lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    await fsp.copyFile(source, path.join(destinationDir, name), fs.constants.COPYFILE_EXCL);
    await fsp.chmod(path.join(destinationDir, name), 0o600);
    count++;
  }
  return count;
}

async function pruneArchives(directory, keep) {
  const archives = [];
  for (const name of await fsp.readdir(directory)) {
    if (!isDataArchive(name)) continue;
    const file = path.join(directory, name);
    const stat = await fsp.lstat(file);
    if (stat.isFile() && !stat.isSymbolicLink()) archives.push({ file, name, modified: stat.mtimeMs });
  }
  archives.sort((a, b) => b.name.localeCompare(a.name) || b.modified - a.modified);
  for (const entry of archives.slice(keep)) await fsp.unlink(entry.file);
}

async function createBackup(config, options = {}) {
  const release = acquireOperation('a backup or restore');
  try { return await createBackupLocked(config, options); }
  finally { release(); }
}

async function createBackupLocked(config, { beforeSnapshot, afterSnapshot }) {
  if (!config.backup) throw new Error('Backup settings are missing from config.json.');
  const outputDir = config.backup.directory;
  await ensureOutputDirectory(outputDir);
  const workDir = await fsp.mkdtemp(path.join(outputDir, '.imagehost-backup-'));
  await fsp.chmod(workDir, 0o700);
  const finalPath = path.join(outputDir, archiveName());
  const partialPath = `${finalPath}.partial`;
  try {
    let copiedImages;
    try {
      if (beforeSnapshot) await beforeSnapshot();
      copiedImages = await copyImages(config.uploadsDir, path.join(workDir, 'images'));
      await dumpDatabase(config, path.join(workDir, 'database.sql'), workDir);
      await fsp.copyFile(config.configPath, path.join(workDir, 'config.json'), fs.constants.COPYFILE_EXCL);
      await fsp.chmod(path.join(workDir, 'config.json'), 0o600);
    } finally {
      // HTTP writes can resume once SQL, images and settings are in the private
      // work directory; compression/retention need not hold the service paused.
      if (afterSnapshot) await afterSnapshot();
    }
    await runRequired('zip', ['-q', '-9', '-r', partialPath, 'database.sql', 'config.json', 'images'], { cwd: workDir });
    if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
      await run('chown', ['imagehost:imagehost', partialPath]);
    }
    await fsp.chmod(partialPath, 0o600);
    await fsp.rename(partialPath, finalPath);
    await pruneArchives(outputDir, config.backup.retentionCount);
    return { file: finalPath, images: copiedImages };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.rm(partialPath, { force: true });
  }
}

async function listBackups(config) {
  const result = [];
  let names;
  try { names = await fsp.readdir(config.backup.directory); }
  catch (err) { if (err.code === 'ENOENT') return result; throw err; }
  for (const name of names) {
    if (!isDataArchive(name)) continue;
    const file = path.join(config.backup.directory, name);
    let stat;
    try { stat = await fsp.lstat(file); }
    catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    result.push({ name, size: stat.size, modifiedAt: stat.mtime.toISOString() });
  }
  result.sort((a, b) => b.name.localeCompare(a.name));
  return result;
}

async function resolveBackup(config, name) {
  if (typeof name !== 'string' || !isDataArchive(name) || path.basename(name) !== name) {
    const err = new Error('Choose a valid server backup.');
    err.code = 'BACKUP_NOT_FOUND';
    throw err;
  }
  const file = path.join(config.backup.directory, name);
  let stat;
  try { stat = await fsp.lstat(file); }
  catch (cause) {
    if (cause.code !== 'ENOENT') throw cause;
    const err = new Error('The selected backup was not found.');
    err.code = 'BACKUP_NOT_FOUND';
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    const err = new Error('The selected backup is not a regular file.');
    err.code = 'BACKUP_NOT_FOUND';
    throw err;
  }
  return file;
}

function nextDailyTime(dailyAt, after = new Date()) {
  const [hour, minute] = dailyAt.split(':').map(Number);
  const next = new Date(after.getFullYear(), after.getMonth(), after.getDate(), hour, minute, 0, 0);
  if (next <= after) next.setDate(next.getDate() + 1);
  return next;
}

async function hasArchiveForLocalDay(directory, day) {
  let names;
  try { names = await fsp.readdir(directory); }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  const [year, month, date] = day.split('-');
  const datePart = `${year}${month}${date}-`;
  return names.some((name) => isDataArchive(name) && name.startsWith(`${ARCHIVE_PREFIX}${datePart}`));
}

function scheduleDaily(config, logger, createScheduledBackup = () => createBackup(config)) {
  if (!config.backup?.enabled) return null;
  let timer = null;
  let stopped = false;

  const scheduleNext = () => {
    if (stopped) return;
    const target = nextDailyTime(config.backup.dailyAt);
    timer = setTimeout(async () => {
      try {
        const day = formatLocalDay();
        if (!(await hasArchiveForLocalDay(config.backup.directory, day))) {
          const result = await createScheduledBackup();
          logger.info(`Daily backup saved: ${result.file} (${result.images} images).`);
        }
      } catch (err) {
        logger.error(`Daily backup failed: ${err.message}`);
      }
      scheduleNext();
    }, Math.max(0, target.getTime() - Date.now()));
    timer.unref?.();
  };

  (async () => {
    try {
      const today = formatLocalDay();
      const [hour, minute] = config.backup.dailyAt.split(':').map(Number);
      const scheduledToday = new Date();
      scheduledToday.setHours(hour, minute, 0, 0);
      if (!(await hasArchiveForLocalDay(config.backup.directory, today)) && Date.now() >= scheduledToday.getTime()) {
        const result = await createScheduledBackup();
        logger.info(`Daily backup saved: ${result.file} (${result.images} images).`);
      }
    } catch (err) {
      logger.error(`Daily backup startup check failed: ${err.message}`);
    }
    scheduleNext();
  })();

  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

function validateArchiveEntries(entries) {
  const seen = new Set();
  let hasDatabase = false;
  for (const entry of entries) {
    if (seen.has(entry)) throw new Error(`Backup contains a duplicate entry: ${entry}`);
    seen.add(entry);
    if (entry === 'database.sql') hasDatabase = true;
    else if (entry === 'config.json') continue;
    else if (entry === 'images/' || (entry.startsWith('images/') && STORED_IMAGE_NAME.test(entry.slice('images/'.length)))) continue;
    else throw new Error(`Backup contains an unexpected file path: ${entry}`);
  }
  if (!hasDatabase || !entries.includes('images/')) {
    throw new Error('Backup ZIP must contain database.sql and an images/ folder.');
  }
}

async function assertExtractedTree(directory) {
  for (const name of await fsp.readdir(directory)) {
    if (!['database.sql', 'config.json', 'images'].includes(name)) throw new Error(`Unexpected extracted file: ${name}`);
    const item = path.join(directory, name);
    const stat = await fsp.lstat(item);
    if (stat.isSymbolicLink() || (name === 'images' ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error(`Backup entry is not a regular file or directory: ${name}`);
    }
  }
  for (const name of await fsp.readdir(path.join(directory, 'images'))) {
    if (!STORED_IMAGE_NAME.test(name)) throw new Error(`Invalid image filename in backup: ${name}`);
    const item = path.join(directory, 'images', name);
    const stat = await fsp.lstat(item);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Backup image is not a regular file: ${name}`);
  }
}

async function extractArchiveFiles(archivePath, directory, entries, limits) {
  // Stream each validated member to an explicitly created regular file instead
  // of asking unzip to materialize archive metadata. In particular, this keeps
  // a symlink-marked "images/" entry from redirecting later writes outside the
  // private restore directory.
  await fsp.mkdir(path.join(directory, 'images'), { mode: 0o700 });
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.endsWith('/')) continue;
    const target = path.join(directory, ...entry.split('/'));
    const fd = await fsp.open(target, 'wx', 0o600);
    try {
      totalBytes += await streamArchiveEntry(archivePath, entry, fd, {
        maxEntryBytes: limits.maxEntryBytes,
        maxTotalBytes: limits.maxTotalBytes,
        alreadyWrittenBytes: totalBytes
      });
    } finally {
      await fd.close();
    }
    await fsp.chmod(target, 0o600);
  }
}

async function streamArchiveEntry(archivePath, entry, file, { maxEntryBytes, maxTotalBytes, alreadyWrittenBytes }) {
  const child = spawn('unzip', ['-p', archivePath, entry], { stdio: ['ignore', 'pipe', 'pipe'] });
  const errors = [];
  let errorBytes = 0;
  child.stderr.on('data', (chunk) => {
    if (errorBytes >= 16 * 1024) return;
    const kept = chunk.subarray(0, 16 * 1024 - errorBytes);
    errors.push(kept);
    errorBytes += kept.length;
  });
  const exit = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('close', (code) => resolve({ code }));
  });

  let entryBytes = 0;
  try {
    for await (const chunk of child.stdout) {
      if (entryBytes + chunk.length > maxEntryBytes) {
        throw new Error(`Backup member exceeds the ${Math.ceil(maxEntryBytes / (1024 * 1024))} MB per-file extraction limit: ${entry}`);
      }
      if (alreadyWrittenBytes + entryBytes + chunk.length > maxTotalBytes) {
        throw new Error(`Backup exceeds the ${Math.ceil(maxTotalBytes / (1024 * 1024))} MB total extraction limit.`);
      }
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new Error(`Could not write extracted backup member: ${entry}`);
        offset += bytesWritten;
      }
      entryBytes += chunk.length;
    }
  } catch (error) {
    child.kill();
    await exit;
    throw error;
  }

  const result = await exit;
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      const error = new Error('The ZIP backup tools are missing. Install them with: apt-get update && apt-get install -y zip unzip');
      error.code = 'BACKUP_COMMAND_MISSING';
      error.command = 'unzip';
      throw error;
    }
    throw result.error;
  }
  if (result.code !== 0) {
    throw new Error(`unzip exited with code ${result.code}: ${Buffer.concat(errors).toString('utf8').trim() || 'no details'}`);
  }
  return entryBytes;
}

async function importDatabase(config, sqlFile, workDir) {
  const optionFile = path.join(workDir, 'restore-client.cnf');
  await fsp.writeFile(optionFile, clientOptions(config.database), { mode: 0o600, flag: 'wx' });
  const input = fs.createReadStream(sqlFile);
  await new Promise((resolve, reject) => {
    let commandIndex = 0;
    const commands = ['mariadb', 'mysql'];
    let settled = false;
    const start = () => {
      // Treat restored SQL as data: otherwise client commands such as \! or
      // source can execute programs or read local files from an uploaded ZIP.
      const child = spawn(commands[commandIndex], [`--defaults-extra-file=${optionFile}`, '--binary-mode', '--local-infile=0', '--', config.database.database], { stdio: ['pipe', 'ignore', 'pipe'] });
      const source = commandIndex === 0 ? input : fs.createReadStream(sqlFile);
      let retrying = false;
      let streamError = null;
      const errors = [];
      let errorBytes = 0;
      child.stderr.on('data', (chunk) => {
        if (errorBytes >= 16 * 1024) return;
        const kept = chunk.subarray(0, 16 * 1024 - errorBytes);
        errors.push(kept);
        errorBytes += kept.length;
      });
      child.once('error', (err) => {
        if (err.code === 'ENOENT' && commandIndex + 1 < commands.length) {
          retrying = true;
          source.unpipe(child.stdin);
          source.destroy();
          child.stdin.destroy();
          commandIndex++;
          start();
        } else if (!settled) {
          source.destroy();
          child.stdin.destroy();
          settled = true;
          reject(err.code === 'ENOENT' ? new Error(`Required command was not found. Install one of: ${commands.join(', ')}.`) : err);
        }
      });
      child.once('close', (code) => {
        if (retrying || settled) return;
        source.destroy();
        settled = true;
        if (streamError) return reject(streamError);
        if (code === 0) return resolve();
        reject(new Error(`${commands[commandIndex]} exited with code ${code}: ${Buffer.concat(errors).toString('utf8').trim() || 'no details'}`));
      });
      const stopImport = (err) => {
        if (settled || retrying) return;
        streamError ||= err;
        source.destroy();
        child.kill();
        // Wait for close before recovery reopens the database or accepts new
        // requests; SIGTERM does not synchronously stop in-flight SQL.
      };
      source.once('error', stopImport);
      source.pipe(child.stdin);
      child.stdin.once('error', stopImport);
    };
    start();
  });
}

function invalidBackupConfig(message) {
  const error = new Error(message);
  error.code = 'INVALID_BACKUP_CONFIG';
  return error;
}

async function prepareConfigRestore(config, savedConfig) {
  if (!savedConfig || typeof savedConfig !== 'object' || Array.isArray(savedConfig)) {
    throw invalidBackupConfig('The saved config.json must contain a JSON object.');
  }
  const originalStat = await fsp.lstat(config.configPath);
  if (!originalStat.isFile() || originalStat.isSymbolicLink() || originalStat.nlink !== 1) {
    throw invalidBackupConfig('The current config.json must be a regular file without links.');
  }
  let file;
  try {
    file = await fsp.open(config.configPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
  } catch (cause) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(cause.code)) throw cause;
    const error = new Error('Config restoration needs write access to config.json. Apply the updated deployment permissions, or disable config restoration to restore data only.');
    error.code = 'BACKUP_CONFIG_NOT_WRITABLE';
    throw error;
  }
  try {
    const openedStat = await file.stat();
    if (!openedStat.isFile() || openedStat.nlink !== 1 || openedStat.ino !== originalStat.ino || openedStat.dev !== originalStat.dev) {
      throw invalidBackupConfig('config.json changed while preparing the restore. Try again.');
    }
    const previous = await file.readFile();
    let current;
    try { current = JSON.parse(previous.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw invalidBackupConfig('The current config.json is not valid JSON. Fix it before restoring.'); }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw invalidBackupConfig('The current config.json must contain a JSON object.');
    }

    // Keep deployment credentials, trust settings and local storage locations
    // on this installation, even when importing an older server's settings.
    const merged = { ...savedConfig, database: current.database };
    const preserve = (target, existing, key) => {
      if (Object.prototype.hasOwnProperty.call(existing, key)) target[key] = existing[key];
      else delete target[key]; // An omitted port keeps the current default.
    };
    for (const key of ['port', 'host', 'trustProxy', 'phpMyAdminEnabled', 'codeGenerator']) {
      preserve(merged, current, key);
    }
    if (merged.backup !== undefined && (!merged.backup || typeof merged.backup !== 'object' || Array.isArray(merged.backup))) {
      throw invalidBackupConfig('The saved backup settings must be a JSON object.');
    }
    const currentDirectory = current.backup?.directory;
    if (merged.backup !== undefined || (currentDirectory && path.resolve(path.dirname(config.configPath), currentDirectory) !== path.join(path.dirname(config.configPath), 'backups'))) {
      merged.backup = { ...savedConfig.backup };
      preserve(merged.backup, current.backup || {}, 'directory');
    }
    if (savedConfig.nginx != null || current.nginx != null) {
      for (const nginx of [savedConfig.nginx, current.nginx]) {
        if (nginx != null && (typeof nginx !== 'object' || Array.isArray(nginx))) {
          throw invalidBackupConfig('The nginx config section must be a JSON object.');
        }
      }
      merged.nginx = { ...savedConfig.nginx };
      for (const key of ['httpPort', 'httpsPort']) preserve(merged.nginx, current.nginx || {}, key);
    }
    let candidate;
    try {
      candidate = fromObject(merged, { rootDir: path.dirname(config.configPath), configPath: config.configPath });
    } catch (error) {
      throw invalidBackupConfig(`The restored config.json is invalid: ${error.message}`);
    }
    // The running pool and SQL import use config.database. Do not silently
    // keep a different target that was edited on disk since service startup.
    for (const key of ['host', 'port', 'database', 'user', 'password']) {
      if (String(candidate.database[key]) !== String(config.database[key])) {
        throw invalidBackupConfig('The current database connection was changed in config.json. Restart the service before restoring so the import uses those settings.');
      }
    }
    if (candidate.uploadsDir !== path.resolve(config.uploadsDir)) {
      throw invalidBackupConfig('The saved config uses a different uploadsDir. Restore data with config restoration disabled, or recover the config and images manually with the service stopped.');
    }
    const contents = Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8');
    const write = async (bytes) => {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
        if (!bytesWritten) throw new Error('Could not write restored config.json.');
        offset += bytesWritten;
      }
      await file.truncate(bytes.length);
      await file.sync();
    };
    return {
      async commit() {
        try { await write(contents); }
        catch (error) {
          try { await write(previous); }
          catch { throw new Error('Writing config.json failed and its previous contents could not be recovered. Restore config.json manually before restarting.'); }
          throw error;
        }
      },
      close: () => file.close()
    };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function restoreBackup(config, archivePath, options = {}) {
  const { beforeImport, afterRestore, restoreConfig = true } = options;
  const release = acquireOperation('a backup or restore');
  let resolvedArchive;
  let workDir;
  let importStarted = false;
  let restored = false;
  let configRestore;
  let configRestored = false;
  try {
    resolvedArchive = path.resolve(archivePath);
    const stat = await fsp.lstat(resolvedArchive);
    if (!stat.isFile() || stat.isSymbolicLink() || path.extname(resolvedArchive).toLowerCase() !== '.zip') {
      throw new Error('Provide a regular .zip backup file.');
    }
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'imagehost-restore-'));
    await fsp.chmod(workDir, 0o700);
    const listing = await runFirstAvailable(['unzip'], ['-Z1', resolvedArchive], { stdout: 'pipe' });
    const entries = listing.split(/\r?\n/).filter(Boolean);
    validateArchiveEntries(entries);
    await extractArchiveFiles(resolvedArchive, workDir, entries, {
      maxEntryBytes: config.backup?.maxRestoreEntrySizeBytes ?? MAX_RESTORE_ENTRY_BYTES,
      maxTotalBytes: config.backup?.maxRestoreTotalSizeBytes ?? MAX_RESTORE_TOTAL_BYTES
    });
    await assertExtractedTree(workDir);
    const configSource = path.join(workDir, 'config.json');
    const legacyConfigMissing = !entries.includes('config.json');
    let savedConfig;
    if (!legacyConfigMissing && restoreConfig) {
      if ((await fsp.stat(configSource)).size > 1024 * 1024) throw invalidBackupConfig('The saved config.json exceeds the 1 MB configuration limit.');
      try { savedConfig = JSON.parse((await fsp.readFile(configSource, 'utf8')).replace(/^\uFEFF/, '')); }
      catch { throw invalidBackupConfig('The saved config.json is not valid JSON.'); }
      configRestore = await prepareConfigRestore(config, savedConfig);
    }
    if (beforeImport) {
      importStarted = true;
      await beforeImport();
    }
    await ensureUploadsDirectory(config.uploadsDir);
    await importDatabase(config, path.join(workDir, 'database.sql'), workDir);
    for (const name of await fsp.readdir(config.uploadsDir)) {
      if (!STORED_IMAGE_NAME.test(name)) continue;
      const target = path.join(config.uploadsDir, name);
      const targetStat = await fsp.lstat(target);
      if (targetStat.isFile() || targetStat.isSymbolicLink()) await fsp.unlink(target);
    }
    for (const name of await fsp.readdir(path.join(workDir, 'images'))) {
      const restoredImage = path.join(config.uploadsDir, name);
      await fsp.copyFile(path.join(workDir, 'images', name), restoredImage);
      await fsp.chmod(restoredImage, 0o600);
      if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
        const directoryOwner = await fsp.stat(config.uploadsDir);
        if (directoryOwner.uid !== process.getuid() || directoryOwner.gid !== process.getgid()) {
          await fsp.chown(restoredImage, directoryOwner.uid, directoryOwner.gid);
        }
      }
    }
    if (configRestore) {
      await configRestore.commit();
      configRestored = true;
    }
    restored = true;
    return { images: (await fsp.readdir(path.join(workDir, 'images'))).length, savedConfig, configRestored, legacyConfigMissing, restartRequired: configRestored };
  } finally {
    try {
      if (importStarted && afterRestore) await afterRestore({ restored, configRestored });
    } finally {
      try {
        if (configRestore) await configRestore.close();
        if (workDir) await fsp.rm(workDir, { recursive: true, force: true });
      } finally { release(); }
    }
  }
}

module.exports = { createBackup, restoreBackup, listBackups, resolveBackup, scheduleDaily, archiveName, isDataArchive, validateArchiveEntries, nextDailyTime };
