import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')

test('loadDatabase benar-benar membaca file, bukan defaultData Low', () => {
  // Konstruktor Low mengisi db.data dengan defaultData sehingga db.data
  // tidak pernah null; guard lama membuat file tidak pernah dibaca dan
  // setiap restart mengosongkan database (groupAccess panel ikut hilang).
  assert.match(main, /let databaseLoaded = false/)
  assert.match(main, /if \(databaseLoaded\) return global\.db\.data/)
  assert.match(main, /await global\.db\.read\(\)/)
  assert.match(main, /databaseLoaded = true/)
  assert.doesNotMatch(main, /if \(global\.db\.data !== null\) return global\.db\.data/)
})

test('database rusak menghentikan bot, bukan ditimpa data kosong', () => {
  assert.match(main, /Gagal membaca database, bot dihentikan agar file tidak tertimpa/)
  assert.match(main, /process\.exit\(1\)/)
})
