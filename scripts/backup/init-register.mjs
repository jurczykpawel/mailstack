// Run once on the owner's computer, with an empty, dedicated register prefix.
import { b2Advice, initTombstoneRegistry } from '../../src/core/offsite.ts';
try {
  await initTombstoneRegistry(process.env);
  console.log('Erasure register initialized; retain TOMBSTONE_REGISTRY_ID with the backups.');
} catch (error) {
  console.error(b2Advice(error, process.env));
  process.exitCode = 1;
}
