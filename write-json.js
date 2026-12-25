import { renameSync, writeFileSync } from 'node:fs';

// Flushed and then renamed, so a power cut leaves the old file or the new one, never half of one.
export function writeJson(file, data) {
  writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600, flush: true });
  renameSync(`${file}.tmp`, file);
}
