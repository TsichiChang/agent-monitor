import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export function openReadOnlyDatabase(path) {
  // Even a read-only SQLite connection can create -wal and -shm on a closed database.
  // A live WAL needs its shared index so the reader sees the latest committed rows.
  const url = pathToFileURL(path)
  if (!existsSync(path + '-wal')) url.searchParams.set('immutable', '1')
  else if (!existsSync(path + '-shm')) throw new Error('Incomplete SQLite WAL')
  return new DatabaseSync(url.href, { readOnly: true, timeout: 500 })
}
