import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alvareth-swgc-access-'))
process.env.ALVARETH_DATA_DIR = dataDir

const {
  DEFAULT_ALLOWED_GROUP_ID,
  groupsCachePath,
  readGroupsCache,
  resolveSwgcAllowedGroups,
  writeGroupsCache
} = await import('../lib/group-directory.js')
const { default: handler, getSwgcCooldownMs, SWGC_MIN_INTERVAL_MS } =
  await import('../plugins/group/tagsw.js')
const { default: groupAccessHandler } = await import('../plugins/owner/groupaccess.js')

const G1 = '120363000000000001@g.us'
const G2 = '120363000000000002@g.us'
const G3 = '120363000000000003@g.us'

function seedCache() {
  writeGroupsCache([
    { id: G1, subject: 'Zeta Grup', participants: 5 },
    { id: G2, subject: 'Alfa Grup', participants: 7 },
    { id: G3, subject: 'Grup Tidak Dicentang', participants: 9 }
  ])
}

function makeMessage(replies) {
  return {
    sender: '6281234567890@s.whatsapp.net',
    chat: '6281234567890@s.whatsapp.net',
    isGroup: false,
    quoted: { text: 'Status tes' },
    message: {},
    reply: async text => { replies.push(String(text)) },
    react: async () => {}
  }
}

function makeConn(sent, relayCalls = []) {
  return {
    groupFetchAllParticipating: async () => {
      throw new Error('picker tidak boleh fetch semua grup saat cache segar')
    },
    groupMetadata: async () => { throw new Error('nama sudah ada di cache') },
    sendMessage: async (_chat, payload) => {
      sent.push(payload)
      return { key: { id: 'picker-' + sent.length } }
    },
    relayMessage: async (...args) => { relayCalls.push(args); return {} }
  }
}

test('izin .swgc: swgcAccess menang, kosong berarti kosong, fallback groupAccess lalu default', () => {
  assert.deepEqual(
    resolveSwgcAllowedGroups({ swgcAccess: { allowedGroups: [G2, G2, 'bukan-grup'] }, groupAccess: { allowedGroups: [G1] } }),
    [G2]
  )
  assert.deepEqual(
    resolveSwgcAllowedGroups({ swgcAccess: { allowedGroups: [] }, groupAccess: { allowedGroups: [G1] } }),
    []
  )
  assert.deepEqual(resolveSwgcAllowedGroups({ groupAccess: { allowedGroups: [G1, G3] } }), [G1, G3])
  assert.deepEqual(resolveSwgcAllowedGroups({}), [DEFAULT_ALLOWED_GROUP_ID])
  assert.deepEqual(resolveSwgcAllowedGroups(undefined), [DEFAULT_ALLOWED_GROUP_ID])
})

test('cache nama grup: shape kontrak panel dan tanpa nomor anggota', () => {
  writeGroupsCache([{
    id: G1,
    subject: 'Grup Uji',
    participants: [
      { id: '6281111111111@s.whatsapp.net' },
      { id: '6282222222222@s.whatsapp.net' }
    ]
  }])
  const raw = fs.readFileSync(groupsCachePath(), 'utf8')
  assert.ok(!raw.includes('6281111111111'), 'nomor anggota tidak boleh masuk cache')
  assert.ok(!raw.includes('6282222222222'), 'nomor anggota tidak boleh masuk cache')
  const cache = readGroupsCache()
  assert.equal(cache.version, 1)
  assert.ok(cache.updatedAt > 0)
  assert.deepEqual(cache.groups, [{ id: G1, subject: 'Grup Uji', participants: 2 }])
})

test('picker .swgc hanya grup dicentang, urut nama, dari cache', async () => {
  seedCache()
  global.db = { data: { settings: { swgcAccess: { allowedGroups: [G1, G2] } } } }
  const sent = []
  const replies = []
  await handler(makeMessage(replies), {
    conn: makeConn(sent), text: '', usedPrefix: '.', command: 'swgc', isAdmin: false, isOwner: false
  })
  assert.equal(replies.length, 0)
  assert.equal(sent.length, 1)
  const rows = sent[0].nativeFlow[0].sections[0].rows
  assert.deepEqual(rows.map(row => row.id.split(/\s+/).pop()), [G2, G1], 'Alfa sebelum Zeta, G3 tidak tampil')
  assert.match(rows[0].title, /Alfa Grup/)
  assert.match(sent[0].text, /Total grup yang diizinkan \.swgc: 2 grup/)
})

test('picker .swgc tanpa grup dicentang membalas instruksi panel', async () => {
  seedCache()
  global.db = { data: { settings: { swgcAccess: { allowedGroups: [] } } } }
  const sent = []
  const replies = []
  await handler(makeMessage(replies), {
    conn: makeConn(sent), text: '', usedPrefix: '.', command: 'swgc', isAdmin: false, isOwner: false
  })
  assert.equal(sent.length, 0)
  assert.match(replies.at(-1), /Belum ada grup yang diizinkan untuk \.swgc/)
  assert.match(replies.at(-1), /panel menu Grup kolom Boleh \.swgc lalu Simpan/)
})

test('swgcselect menolak grup yang izinnya dicabut di tengah sesi', async () => {
  seedCache()
  global.db = { data: { settings: { swgcAccess: { allowedGroups: [G1] } } } }
  const sent = []
  const relayCalls = []
  const replies = []
  const m = makeMessage(replies)
  const conn = makeConn(sent, relayCalls)
  await handler(m, { conn, text: '', usedPrefix: '.', command: 'swgc', isAdmin: false, isOwner: false })
  const row = sent[0].nativeFlow[0].sections[0].rows[0]
  const [, token, groupId] = row.id.replace(/^\./, '').split(/\s+/)
  assert.equal(groupId, G1)

  // Panel mencabut centang setelah picker tampil.
  global.db.data.settings.swgcAccess.allowedGroups = []
  await handler(m, {
    conn, text: `${token} ${groupId}`, usedPrefix: '.', command: 'swgcselect', isAdmin: false, isOwner: false
  })
  assert.equal(relayCalls.length, 0, 'status tidak boleh terkirim ke grup yang sudah tidak diizinkan')
  assert.match(replies.at(-1), /sudah tidak diizinkan untuk \.swgc/)
})

test('cooldown rate limit eskalasi 60/180/300 dan interval minimum 30 detik', () => {
  assert.equal(SWGC_MIN_INTERVAL_MS, 30000)
  assert.equal(getSwgcCooldownMs(0), 60000)
  assert.equal(getSwgcCooldownMs(1), 180000)
  assert.equal(getSwgcCooldownMs(2), 300000)
  assert.equal(getSwgcCooldownMs(9), 300000)
})

test('.groupaccess swgc add/list/remove menulis settings.swgcAccess yang sama', async () => {
  seedCache()
  const writes = []
  global.db = {
    data: { settings: { groupAccess: { enabled: true, allowedGroups: [G1] } } },
    write: async () => { writes.push(1) }
  }
  const replies = []
  const m = makeMessage(replies)
  const conn = { sendMessage: async () => ({}) }
  const run = args => groupAccessHandler(m, { conn, args, usedPrefix: '.', command: 'groupaccess' })

  await run(['swgc', 'list'])
  assert.match(replies.at(-1), /fallback daftar grup yang diizinkan bot/)
  assert.match(replies.at(-1), /Zeta Grup/)

  await run(['swgc', 'add', G2])
  assert.deepEqual(global.db.data.settings.swgcAccess.allowedGroups, [G1, G2],
    'daftar efektif lama dipertahankan saat pengaturan khusus pertama ditulis')
  assert.ok(global.db.data.settings.swgcAccess.updatedAt > 0)

  await run(['swgc', 'remove', G1])
  assert.deepEqual(global.db.data.settings.swgcAccess.allowedGroups, [G2])
  assert.equal(writes.length, 2)
})
