// Status proses bot untuk panel lokal.
//
// Kontrak file (panel membaca persis format ini):
//   (ALVARETH_DATA_DIR || ~/.alvareth-bot-data)/progress.json
//   {"version":1,"updatedAt":<epoch ms>,"jobs":[job,...]} terbaru dulu, maks 40.
//   job: {id, feature, command, title, stage, percent|null,
//         status:"running"|"done"|"error", message,
//         chatType:"group"|"private", startedAt, updatedAt, finishedAt|null}
//
// Privasi: file ini TIDAK boleh berisi nomor/JID/nama user/isi pesan/URL.
// Semua teks disanitasi sebelum ditulis. Kegagalan progress tidak boleh
// menggagalkan fitur: semua fungsi publik aman dari throw.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

const MAX_JOBS = 40
const STALE_RUNNING_MS = 30 * 60 * 1000
const WRITE_THROTTLE_MS = 250

let jobs = null
let loadedPath = ''
let lastWriteAt = 0
let writeTimer = null
const messageJobs = new Map() // kunci internal pesan -> jobId (tidak ditulis ke file)
const messageObjects = new WeakMap() // objek m -> jobId
const context = new AsyncLocalStorage() // { jobId, range:{min,max,stage}|null }

export function progressFilePath() {
  const dir = process.env.ALVARETH_DATA_DIR
    ? path.resolve(process.env.ALVARETH_DATA_DIR)
    : path.join(os.homedir(), '.alvareth-bot-data')
  return path.join(dir, 'progress.json')
}

function sanitizeText(value, max = 160) {
  return String(value ?? '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[tautan]')
    .replace(/[\w.+-]+@(?:s\.whatsapp\.net|g\.us|lid|c\.us|broadcast)/gi, '[id]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[nomor]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function clampPercent(value) {
  if (value === null || value === undefined) return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n)))
}

function normalizeJob(raw) {
  if (!raw || typeof raw !== 'object') return null
  const status = ['running', 'done', 'error'].includes(raw.status) ? raw.status : 'error'
  return {
    id: sanitizeText(raw.id, 64) || crypto.randomUUID(),
    feature: sanitizeText(raw.feature, 60) || 'fitur',
    command: sanitizeText(raw.command, 60),
    title: sanitizeText(raw.title, 80) || 'Proses bot',
    stage: sanitizeText(raw.stage, 120) || 'Memproses',
    percent: clampPercent(raw.percent),
    status,
    message: sanitizeText(raw.message, 200),
    chatType: raw.chatType === 'group' ? 'group' : 'private',
    startedAt: Number(raw.startedAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    finishedAt: raw.finishedAt ? Number(raw.finishedAt) : null
  }
}

function ensureLoaded() {
  const file = progressFilePath()
  if (jobs && loadedPath === file) return
  loadedPath = file
  jobs = []
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(data?.jobs)) {
      jobs = data.jobs.map(normalizeJob).filter(Boolean).slice(0, MAX_JOBS)
    }
  } catch {}
}

function writeNow() {
  try {
    ensureLoaded()
    const file = progressFilePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const payload = JSON.stringify({ version: 1, updatedAt: Date.now(), jobs: jobs.slice(0, MAX_JOBS) })
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(tmp, payload)
    fs.renameSync(tmp, file)
    lastWriteAt = Date.now()
  } catch {
    // Progress bersifat observasi; kegagalan tulis tidak boleh mengganggu bot.
  }
}

function scheduleWrite(force = false) {
  const now = Date.now()
  if (force || now - lastWriteAt >= WRITE_THROTTLE_MS) {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null }
    writeNow()
    return
  }
  if (!writeTimer) {
    writeTimer = setTimeout(() => { writeTimer = null; writeNow() }, WRITE_THROTTLE_MS - (now - lastWriteAt))
    if (typeof writeTimer.unref === 'function') writeTimer.unref()
  }
}

export function flushProgress() {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null }
  writeNow()
}

function markStaleJobs(now = Date.now()) {
  let changed = false
  for (const job of jobs) {
    if (job.status === 'running' && now - job.updatedAt > STALE_RUNNING_MS) {
      job.status = 'error'
      job.stage = 'Terputus'
      job.message = 'Proses terputus (tidak ada kabar lebih dari 30 menit).'
      job.finishedAt = now
      job.updatedAt = now
      changed = true
    }
  }
  return changed
}

/** Panggil saat bot start: job running sisa restart tidak boleh menggantung. */
export function resetProgressOnStartup() {
  try {
    ensureLoaded()
    const now = Date.now()
    let changed = false
    for (const job of jobs) {
      if (job.status === 'running') {
        job.status = 'error'
        job.stage = 'Terputus'
        job.message = 'Proses terputus karena bot restart.'
        job.finishedAt = now
        job.updatedAt = now
        changed = true
      }
    }
    if (changed || jobs.length) scheduleWrite(true)
  } catch {}
}

export function startJob(meta = {}) {
  try {
    ensureLoaded()
    const now = Date.now()
    markStaleJobs(now)
    const job = normalizeJob({
      id: crypto.randomUUID(),
      feature: meta.feature || 'fitur',
      command: meta.command || '',
      title: meta.title || 'Proses bot',
      stage: meta.stage || 'Memproses perintah',
      percent: meta.percent === undefined ? null : meta.percent,
      status: 'running',
      message: meta.message || '',
      chatType: meta.chatType === 'group' ? 'group' : 'private',
      startedAt: now,
      updatedAt: now,
      finishedAt: null
    })
    jobs.unshift(job)
    jobs = jobs.slice(0, MAX_JOBS)
    scheduleWrite(true)
    return job.id
  } catch {
    return null
  }
}

function findJob(id) {
  ensureLoaded()
  return jobs.find(job => job.id === id) || null
}

export function updateJob(id, patch = {}) {
  try {
    if (!id) return false
    const job = findJob(id)
    if (!job || job.status !== 'running') return false
    if (patch.stage !== undefined) job.stage = sanitizeText(patch.stage, 120) || job.stage
    if (patch.title !== undefined) job.title = sanitizeText(patch.title, 80) || job.title
    if (patch.message !== undefined) job.message = sanitizeText(patch.message, 200)
    if (patch.percent !== undefined) {
      const next = clampPercent(patch.percent)
      // Persen tidak mundur saat retry/fallback (mis. TikTok ganti provider).
      job.percent = next === null ? null
        : job.percent === null ? next
        : Math.max(job.percent, next)
    }
    job.updatedAt = Date.now()
    scheduleWrite(false)
    return true
  } catch {
    return false
  }
}

function finalizeJob(id, status, message, stage) {
  try {
    if (!id) return false
    const job = findJob(id)
    if (!job || job.status !== 'running') return false
    const now = Date.now()
    job.status = status
    if (stage) job.stage = sanitizeText(stage, 120)
    if (status === 'done') {
      job.percent = 100
      if (!stage) job.stage = 'Selesai'
    }
    if (message !== undefined && message !== null && String(message).trim()) {
      job.message = sanitizeText(message, 200)
    } else if (status === 'done' && !job.message) {
      job.message = 'Selesai.'
    }
    job.finishedAt = now
    job.updatedAt = now
    for (const [key, value] of messageJobs) if (value === id) messageJobs.delete(key)
    scheduleWrite(true)
    return true
  } catch {
    return false
  }
}

export function finishJob(id, message) {
  return finalizeJob(id, 'done', message)
}

export function failJob(id, message) {
  return finalizeJob(id, 'error', message || 'Proses gagal.')
}

/** Job selesai karena menunggu pilihan user (menu interaktif), bukan menggantung. */
export function waitingJob(id, message = 'Menunggu pilihan user') {
  return finalizeJob(id, 'done', message, 'Menunggu pilihan user')
}

export function getJob(id) {
  try {
    const job = findJob(id)
    return job ? { ...job } : null
  } catch {
    return null
  }
}

export function listJobs() {
  try {
    ensureLoaded()
    return jobs.map(job => ({ ...job }))
  } catch {
    return []
  }
}

// ---------- Konteks async: helper dalam plugin memperbarui job yang sama ----------
export function runWithJobContext(jobId, fn) {
  return context.run({ jobId, range: null }, fn)
}

export function currentJobId() {
  return context.getStore()?.jobId || null
}

export function updateCurrentJob(patch) {
  const id = currentJobId()
  return id ? updateJob(id, patch) : false
}

/** Tetapkan rentang persen untuk unduhan/render berikutnya di konteks ini. */
export function setCurrentJobRange(min, max, stage) {
  const store = context.getStore()
  if (!store) return false
  store.range = { min: Number(min) || 0, max: Number(max) || 100, stage: stage || '' }
  if (stage) updateJob(store.jobId, { stage, percent: store.range.min })
  return true
}

/** Laporkan fraksi 0..1 (unduhan/FFmpeg) terpetakan ke rentang aktif. */
export function reportCurrentJobFraction(fraction, stage) {
  const store = context.getStore()
  if (!store) return false
  const f = Math.max(0, Math.min(1, Number(fraction) || 0))
  const range = store.range || { min: 0, max: 100, stage: '' }
  const percent = range.min + f * (range.max - range.min)
  return updateJob(store.jobId, { stage: stage || range.stage || undefined, percent })
}

// ---------- Pemetaan pesan -> job (internal saja, tidak ditulis ke file) ----------
function messageKey(m) {
  const id = m?.key?.id || m?.id || ''
  if (!id) return ''
  return [String(m?.chat || ''), String(m?.sender || ''), String(id)].join('|')
}

export function bindJobToMessage(m, jobId) {
  try {
    if (!m || !jobId) return
    messageObjects.set(m, jobId)
    const key = messageKey(m)
    if (key) messageJobs.set(key, jobId)
  } catch {}
}

export function jobIdForMessage(m) {
  try {
    if (!m) return currentJobId()
    return messageObjects.get(m) || messageJobs.get(messageKey(m)) || currentJobId()
  } catch {
    return null
  }
}

/** Perbarui job milik pesan ini tanpa plugin perlu membawa id. */
export function setProgressForMessage(m, patch = {}) {
  const id = jobIdForMessage(m)
  return id ? updateJob(id, patch) : false
}

/**
 * Objek progress untuk plugin: extra.progress / m.progress.
 * update(stage, percent, message) atau update({stage, percent, message}).
 */
export function createProgressHandle(jobId) {
  const normalizePatch = (stage, percent, message) => {
    if (stage && typeof stage === 'object') return stage
    const patch = {}
    if (stage !== undefined) patch.stage = stage
    if (percent !== undefined) patch.percent = percent
    if (message !== undefined) patch.message = message
    return patch
  }
  return {
    id: jobId,
    update(stage, percent, message) { return updateJob(jobId, normalizePatch(stage, percent, message)) },
    setTitle(title) { return updateJob(jobId, { title }) },
    setRange(min, max, stage) {
      const store = context.getStore()
      if (store && store.jobId === jobId) return setCurrentJobRange(min, max, stage)
      if (stage) return updateJob(jobId, { stage, percent: min })
      return false
    },
    reportFraction(fraction, stage) {
      const store = context.getStore()
      if (store && store.jobId === jobId) return reportCurrentJobFraction(fraction, stage)
      return false
    },
    finish(message) { return finishJob(jobId, message) },
    done(message) { return finishJob(jobId, message) },
    waiting(message) { return waitingJob(jobId, message) },
    fail(message) { return failJob(jobId, message) }
  }
}

/** Jalankan fn sebagai satu job; selesai/gagal tercatat, error diteruskan. */
export async function withJob(meta, fn) {
  const id = startJob(meta)
  try {
    const result = await runWithJobContext(id, () => fn(createProgressHandle(id)))
    finishJob(id)
    return result
  } catch (error) {
    failJob(id, sanitizeText(error?.message || 'Proses gagal.', 200))
    throw error
  }
}
