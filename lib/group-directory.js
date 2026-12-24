// Direktori nama grup untuk panel + izin .swgc per grup.
//
// Kontrak file cache (panel membaca persis format ini):
//   (ALVARETH_DATA_DIR || ~/.alvareth-bot-data)/groups-cache.json
//   {"version":1,"updatedAt":<epoch ms>,
//    "groups":[{"id":"...@g.us","subject":"Nama Grup","participants":123}]}
// Hanya id/nama/jumlah anggota — TANPA nomor/JID anggota.
//
// Izin .swgc disimpan di database settings.swgcAccess =
// {"allowedGroups":[...],"updatedAt":epoch,"updatedBy":"panel"}.
// Bila belum pernah disimpan panel, fallback ke
// settings.groupAccess.allowedGroups, lalu default bawaan handler.
//
// Semua fungsi aman dari throw: kegagalan cache/refresh tidak boleh
// mengganggu bot atau fitur .swgc.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const GROUPS_CACHE_MAX_AGE_MS = 30 * 60 * 1000
// Samakan dengan default bawaan handler.js (groupAccess belum diatur).
export const DEFAULT_ALLOWED_GROUP_ID = '120363424686467256@g.us'

export function groupsCachePath() {
  const dir = process.env.ALVARETH_DATA_DIR
    ? path.resolve(process.env.ALVARETH_DATA_DIR)
    : path.join(os.homedir(), '.alvareth-bot-data')
  return path.join(dir, 'groups-cache.json')
}

function cleanSubject(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
}

function participantCount(group) {
  if (Array.isArray(group?.participants)) return group.participants.length
  const n = Number(group?.participants)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}

/** Normalisasi daftar/object grup Baileys jadi entri cache yang aman. */
export function normalizeGroupEntries(input) {
  const list = Array.isArray(input)
    ? input
    : (input && typeof input === 'object' ? Object.values(input) : [])
  const byId = new Map()
  for (const group of list) {
    const id = String(group?.id || '').trim()
    if (!id.endsWith('@g.us') || /\s/.test(id)) continue
    byId.set(id, {
      id,
      subject: cleanSubject(group.subject) || 'Grup tanpa nama',
      participants: participantCount(group)
    })
  }
  return [...byId.values()].sort((a, b) =>
    a.subject.localeCompare(b.subject, 'id') || a.id.localeCompare(b.id))
}

export function readGroupsCache() {
  try {
    const data = JSON.parse(fs.readFileSync(groupsCachePath(), 'utf8'))
    return {
      version: 1,
      updatedAt: Number(data?.updatedAt) || 0,
      groups: normalizeGroupEntries(Array.isArray(data?.groups) ? data.groups : [])
    }
  } catch {
    return { version: 1, updatedAt: 0, groups: [] }
  }
}

function writeCacheFile(groups) {
  const file = groupsCachePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const payload = JSON.stringify({ version: 1, updatedAt: Date.now(), groups })
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, payload)
  fs.renameSync(tmp, file)
  return { version: 1, updatedAt: Date.now(), groups }
}

/** Tulis cache (atomik). merge=true menggabung per id, sisanya dipertahankan. */
export function writeGroupsCache(groups, { merge = false } = {}) {
  try {
    const incoming = normalizeGroupEntries(groups)
    let finalGroups = incoming
    if (merge) {
      const byId = new Map(readGroupsCache().groups.map(group => [group.id, group]))
      for (const group of incoming) byId.set(group.id, group)
      finalGroups = normalizeGroupEntries([...byId.values()])
    }
    return writeCacheFile(finalGroups)
  } catch {
    return readGroupsCache()
  }
}

/** Perbarui sebagian entri cache (mis. metadata grup yang baru diambil). */
export function updateGroupsCache(groups) {
  return writeGroupsCache(groups, { merge: true })
}

export function isGroupsCacheStale(cache = readGroupsCache(), maxAgeMs = GROUPS_CACHE_MAX_AGE_MS) {
  if (!cache?.groups?.length) return true
  return Date.now() - (Number(cache.updatedAt) || 0) > maxAgeMs
}

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timeout')), ms)
      if (typeof timer.unref === 'function') timer.unref()
    })
  ]).finally(() => clearTimeout(timer))
}

/**
 * Ambil semua grup yang diikuti bot SEKALI lalu simpan ke cache.
 * Single-flight: panggilan bersamaan berbagi satu fetch. Bila cache
 * masih segar dan force=false, tidak fetch sama sekali — inilah yang
 * mengurangi beban rate-limit dibanding fetch 93 grup tiap .swgc.
 */
export async function refreshGroupDirectory(conn, { force = false, timeoutMs = 30000 } = {}) {
  const cache = readGroupsCache()
  if (!force && !isGroupsCacheStale(cache)) return cache
  if (typeof conn?.groupFetchAllParticipating !== 'function') return cache
  if (global.__ALVARETH_GROUP_DIRECTORY_REFRESH) {
    return global.__ALVARETH_GROUP_DIRECTORY_REFRESH
  }
  const job = (async () => {
    try {
      const all = await withTimeout(
        conn.groupFetchAllParticipating(),
        timeoutMs,
        'groupFetchAllParticipating'
      )
      const groups = normalizeGroupEntries(all)
      if (groups.length) return writeGroupsCache(groups)
      return readGroupsCache()
    } catch (error) {
      console.warn('[GROUP DIRECTORY] Refresh nama grup gagal:', error?.message || error)
      return readGroupsCache()
    } finally {
      if (global.__ALVARETH_GROUP_DIRECTORY_REFRESH === job) {
        delete global.__ALVARETH_GROUP_DIRECTORY_REFRESH
      }
    }
  })()
  global.__ALVARETH_GROUP_DIRECTORY_REFRESH = job
  return job
}

/** Interval refresh 30 menit; idempoten, timer unref agar tidak menahan proses. */
export function startGroupDirectoryAutoRefresh(getConn) {
  if (global.__ALVARETH_GROUP_DIRECTORY_TIMER) return global.__ALVARETH_GROUP_DIRECTORY_TIMER
  const timer = setInterval(() => {
    try {
      const conn = typeof getConn === 'function' ? getConn() : getConn
      if (conn) refreshGroupDirectory(conn).catch(() => {})
    } catch {}
  }, GROUPS_CACHE_MAX_AGE_MS)
  if (typeof timer.unref === 'function') timer.unref()
  global.__ALVARETH_GROUP_DIRECTORY_TIMER = timer
  return timer
}

function cleanAllowedIds(value) {
  if (!Array.isArray(value)) return null
  return [...new Set(value
    .map(id => String(id || '').trim())
    .filter(id => id.endsWith('@g.us') && !/\s/.test(id)))]
}

/**
 * Grup yang boleh ditawari/dikirimi .swgc.
 * Urutan: settings.swgcAccess (panel) -> settings.groupAccess ->
 * default bawaan handler. swgcAccess yang ada tapi kosong berarti
 * memang tidak ada grup dicentang (bukan fallback).
 */
export function resolveSwgcAllowedGroups(settings) {
  const swgc = cleanAllowedIds(settings?.swgcAccess?.allowedGroups)
  if (swgc) return swgc
  const groupAccess = cleanAllowedIds(settings?.groupAccess?.allowedGroups)
  if (groupAccess) return groupAccess
  return [DEFAULT_ALLOWED_GROUP_ID]
}
