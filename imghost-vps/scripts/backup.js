'use strict';

const { load } = require('../src/config');
const { createBackup, restoreBackup } = require('../src/backup');

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = load();
  if (command === 'create' && args.length === 0) {
    const result = await createBackup(config);
    console.log(`Backup created: ${result.file} (${result.images} images).`);
    return;
  }
  if (command === 'restore' && (args.length === 1 || (args.length === 2 && args[1] === '--keep-config'))) {
    const result = await restoreBackup(config, args[0], { restoreConfig: args[1] !== '--keep-config' });
    console.log(`Database and ${result.images} images restored. ${result.configRestored ? 'Saved config.json restored.' : 'Current config.json was kept.'}`);
    if (result.legacyConfigMissing) console.log('This older backup does not contain config.json.');
    console.log('Restart the imagehost service when the restore is complete.');
    return;
  }
  throw new Error('Usage: node scripts/backup.js create | restore <backup.zip> [--keep-config]');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
