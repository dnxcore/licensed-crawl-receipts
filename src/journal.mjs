// A small durable key/value record. Writes go through a temporary file so a crash leaves either the
// old contents or the new, never half a file.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function openJournal(file) {
  let entries = {};
  try {
    entries = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let writing = Promise.resolve();
  const save = () => {
    writing = writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    return writing;
  };
  return {
    get: (key) => entries[key],
    all: () => Object.entries(entries),
    put(key, fields) {
      entries[key] = { ...entries[key], ...fields, at: new Date().toISOString() };
      return save();
    },
    remove(key) {
      delete entries[key];
      return save();
    },
  };
}
