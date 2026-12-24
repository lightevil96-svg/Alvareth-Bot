import { generateWAMessageFromContent, proto } from 'baileys'
import { tiktokSearch, tiktokScrape, getTikTokPhotoPost } from '../../lib/scrape/tikwm.js'
import {
  downloadYoutubeVideoYtDlp,
  getYtDlpMediaMetadata,
  cleanupDownload as cleanupYtDlpDownload
} from '../../lib/scrape/youtube.js'
import axios from 'axios'
import { updateCurrentJob, setCurrentJobRange, reportCurrentJobFraction } from '../../lib/progress.js'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { fileTypeFromFile } from 'file-type'
import {
  getTikTokOutputQualities,
  getTikTokScaleFilter,
  parseTikTokSlideDurations,
  buildTikTokCaptionCopy,
  buildTikTokCaptionCopyButton,
  buildTikTokVideoMenuButtons
} from '../../lib/tiktok-workflow.js'
import {
  decideTikTokOutput,
  rankTikTokSource,
  compareTikTokSources,
  isTikTokQualityCeiling,
  couldTikTokMetadataBeatSource,
  sortTikTokCandidates,
  parseFrameRate
} from '../../lib/tiktok-fastpath.js'

const MAX_VIDEO_BYTES = 150 * 1024 * 1024
const MAX_TIKTOK_PHOTOS = 40
const MAX_TIKTOK_PHOTO_BYTES = 120 * 1024 * 1024
// Budget lunak perburuan kualitas tertinggi lintas provider
// (TikWM/SaveAPI/embed/yt-dlp). Semua kandidat di-probe (unduh+ffprobe)
// tanpa render pembanding dan render/remux hanya sekali pada pemenang,
// jadi budget ini tidak lagi meledak seperti jalur lama 136-447 detik.
// Hasil terbaik yang sudah di tangan tidak hilang bila provider lain
// timeout/gagal; watermark tetap pilihan terakhir di luar budget.
const PROVIDER_HUNT_BUDGET_MS = 150 * 1000
// Transcode hanya terjadi bila sumber memang tidak WA-aman. superfast +
// crf 22 jauh lebih cepat dari veryfast/crf20 lama dengan kualitas yang
// masih bagus untuk WA; threads dibatasi agar tidak oversubscribe CPU
// Chromebook yang kecil (1,5 vCPU bersama).
const TRANSCODE_PRESET = 'superfast'
const TRANSCODE_CRF = '22'
const TRANSCODE_THREADS = String(Math.max(2, Math.min(3, os.cpus().length || 2)))

// Cache the original photo from a successful .tt render so the button doesn't
// have to call TikWM again. Short TikTok URLs can fail on a second scrape.
const SINGLE_PHOTO_CACHE_TTL_MS = 15 * 60 * 1000
const SINGLE_PHOTO_CACHE_MAX_ENTRIES = 10
const SINGLE_PHOTO_CACHE_MAX_BYTES = 10 * 1024 * 1024
const singlePhotoCache = new Map()

// A WhatsApp interactive-button reply can be delivered more than once by some
// clients/session states. Make .ttfoto idempotent per chat, sender, and source URL.
const PHOTO_ACTION_PROCESSING_TTL_MS = 3 * 60 * 1000
const PHOTO_ACTION_SENT_TTL_MS = 60 * 1000
const PHOTO_ACTION_MAX_ENTRIES = 100
const photoActionDedup = new Map()

function claimPhotoAction(chat, sender, url) {
  const now = Date.now()
  for (const [key, entry] of photoActionDedup) {
    if (!entry || entry.expiresAt <= now) photoActionDedup.delete(key)
  }

  const key = [String(chat || ''), String(sender || ''), normalizeTikTokCacheKey(url)].join('|')
  const existing = photoActionDedup.get(key)
  if (existing && existing.expiresAt > now) {
    return { key, acquired: false, state: existing.state }
  }

  photoActionDedup.set(key, {
    state: 'processing',
    expiresAt: now + PHOTO_ACTION_PROCESSING_TTL_MS
  })
  while (photoActionDedup.size > PHOTO_ACTION_MAX_ENTRIES) {
    const oldestKey = photoActionDedup.keys().next().value
    if (oldestKey === undefined) break
    photoActionDedup.delete(oldestKey)
  }
  return { key, acquired: true }
}

function markPhotoActionSent(key) {
  if (!key) return
  photoActionDedup.set(key, {
    state: 'sent',
    expiresAt: Date.now() + PHOTO_ACTION_SENT_TTL_MS
  })
}

function releasePhotoAction(key) {
  if (key && photoActionDedup.get(key)?.state === 'processing') {
    photoActionDedup.delete(key)
  }
}

function normalizeTikTokCacheKey(input) {
  try {
    const parsed = new URL(String(input || '').trim())
    parsed.hash = ''
    parsed.search = ''
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    return parsed.origin.toLowerCase() + parsed.pathname
  } catch {
    return String(input || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '')
  }
}

function pruneSinglePhotoCache() {
  const now = Date.now()
  for (const [key, value] of singlePhotoCache) {
    if (!value || value.expiresAt <= now) singlePhotoCache.delete(key)
  }
  while (singlePhotoCache.size > SINGLE_PHOTO_CACHE_MAX_ENTRIES) {
    const oldestKey = singlePhotoCache.keys().next().value
    if (oldestKey === undefined) break
    singlePhotoCache.delete(oldestKey)
  }
}

function getCachedSinglePhoto(url) {
  pruneSinglePhotoCache()
  const key = normalizeTikTokCacheKey(url)
  const cached = singlePhotoCache.get(key)
  if (!cached || cached.expiresAt <= Date.now()) return null
  singlePhotoCache.delete(key)
  singlePhotoCache.set(key, cached)
  return cached
}

function cacheSinglePhoto(url, photo) {
  if (!url || !Buffer.isBuffer(photo?.imageBuffer) || !photo.imageBuffer.length) return
  if (photo.imageBuffer.length > SINGLE_PHOTO_CACHE_MAX_BYTES) return
  pruneSinglePhotoCache()
  const key = normalizeTikTokCacheKey(url)
  singlePhotoCache.delete(key)
  singlePhotoCache.set(key, {
    ...photo,
    expiresAt: Date.now() + SINGLE_PHOTO_CACHE_TTL_MS
  })
  pruneSinglePhotoCache()
}

const PHOTO_POST_CACHE_TTL_MS = 15 * 60 * 1000
const PHOTO_POST_CACHE_MAX_ENTRIES = 10
const photoPostCache = new Map()

function prunePhotoPostCache() {
  const now = Date.now()
  for (const [key, value] of photoPostCache) {
    if (!value || value.expiresAt <= now) photoPostCache.delete(key)
  }
  while (photoPostCache.size > PHOTO_POST_CACHE_MAX_ENTRIES) {
    const oldestKey = photoPostCache.keys().next().value
    if (oldestKey === undefined) break
    photoPostCache.delete(oldestKey)
  }
}

function cachePhotoPost(url, post) {
  if (!url || !Array.isArray(post?.images) || !post.images.length) return
  prunePhotoPostCache()
  const key = normalizeTikTokCacheKey(url)
  const entries = post.images.map((image, index) => ({
    image,
    liveVideo: post.liveVideos?.[index] || null
  })).filter(entry =>
    typeof entry.image === 'string' &&
    (entry.image.startsWith('https://') || entry.image.startsWith('http://'))
  )
  photoPostCache.delete(key)
  photoPostCache.set(key, {
    title: String(post.title || 'TikTok Photo Post'),
    author: String(post.author || 'Unknown'),
    audio: post.audio || null,
    images: entries.map(entry => entry.image),
    liveVideos: entries.map(entry => entry.liveVideo),
    expiresAt: Date.now() + PHOTO_POST_CACHE_TTL_MS
  })
  prunePhotoPostCache()
}

function getCachedPhotoPost(url) {
  prunePhotoPostCache()
  const key = normalizeTikTokCacheKey(url)
  const cached = photoPostCache.get(key)
  if (!cached || cached.expiresAt <= Date.now()) return null
  photoPostCache.delete(key)
  photoPostCache.set(key, cached)
  return {
    type: 'image',
    isPhotoPost: true,
    title: cached.title,
    author: cached.author,
    audio: cached.audio,
    images: [...cached.images],
    liveVideos: [...(cached.liveVideos || [])]
  }
}

// Some messages in this Baileys fork are protobuf-converted objects without the
// serializer prototype methods. Send reactions through the socket directly.
function isSocketReady(conn) {
  const ws = conn?.ws
  if (!ws) return false
  if (typeof ws.isOpen === 'boolean') return ws.isOpen
  if (typeof ws.readyState === 'number') return ws.readyState === 1
  return false
}

// A .tt task can take several minutes. During that time main.js may replace
// global.conn, so never keep using the socket captured when the command began.
async function waitForActiveConnection(fallbackConn, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  let lastNotice = 0

  while (Date.now() < deadline) {
    const candidate = globalThis.conn?.sendMessage ? globalThis.conn : fallbackConn
    if (isSocketReady(candidate)) return candidate

    if (Date.now() - lastNotice >= 10000) {
      console.log('[TikTok] Menunggu koneksi WhatsApp pulih sebelum mengirim hasil...')
      lastNotice = Date.now()
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }

  throw new Error('Koneksi WhatsApp belum pulih setelah 90 detik. Jalankan ulang perintah .tt.')
}

function isGroupMetadataRateLimitError(error) {
  const message = String(error?.message || error || '')
  const stack = String(error?.stack || '')
  return /rate-overlimit|rate[ -]over[ -]limit|too many requests|429/i.test(message) &&
    /groupMetadata|groups[.]js|messages-send[.]js/i.test(stack)
}
async function sendMessageWithReconnect(fallbackConn, ...args) {
  let active = await waitForActiveConnection(fallbackConn)
  const reconnectDeadline = Date.now() + 300000
  let metadataRetry = 0
  let loggedSocketWait = false

  while (Date.now() < reconnectDeadline) {
    try {
      return await active.sendMessage(...args)
    } catch (error) {
      if (isGroupMetadataRateLimitError(error) && metadataRetry < 2) {
        const delayMs = metadataRetry === 0 ? 5000 : 10000
        metadataRetry += 1
        console.warn(
          '[TikTok] WhatsApp membatasi permintaan metadata grup; mencoba ulang pengiriman dalam ' +
          Math.ceil(delayMs / 1000) + ' detik (percobaan ' + metadataRetry + '/2).'
        )
        await new Promise(resolve => setTimeout(resolve, delayMs))
        active = await waitForActiveConnection(globalThis.conn || fallbackConn)
        continue
      }

      if (!/connection closed|connection is closed/i.test(String(error?.message || error))) {
        throw error
      }

      if (!loggedSocketWait) {
        console.warn('[TikTok] Socket tertutup saat mengirim; menunggu socket pengganti...')
        loggedSocketWait = true
      }
      const next = globalThis.conn
      if (next && next !== active && typeof next.sendMessage === 'function' && isSocketReady(next)) {
        console.log('[TikTok] Socket pengganti aktif; mengirim hasil yang sudah diproses.')
        active = next
        continue
      }
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }

  throw new Error('Socket WhatsApp baru tidak tersedia setelah 5 menit. Media sudah diproses; coba ulang .tt setelah bot tersambung.')
}

async function reactSafe(conn, m, text) {
  if (!m?.chat || !m?.key) return
  const active = globalThis.conn?.sendMessage && isSocketReady(globalThis.conn)
    ? globalThis.conn
    : conn
  if (!isSocketReady(active)) return
  try {
    await active.sendMessage(m.chat, { react: { text, key: m.key } })
  } catch (error) {
    // Reaction is optional; a stale socket must not make a successful download fail.
    if (!/connection closed|connection is closed/i.test(String(error?.message || error))) {
      console.warn('[TikTok] Gagal mengirim reaksi:', error?.message || error)
    }
  }
}

// Accept a TikTok URL even when it is pasted beside other text or punctuation.
function extractTikTokUrl(input) {
  const candidates = String(input || '').match(/https?:\/\/[^\s<>"']+/gi) || []
  for (const raw of candidates) {
    const candidate = raw.replace(/[),\].!?;:]+$/g, '')
    try {
      const parsed = new URL(candidate)
      const host = parsed.hostname.toLowerCase()
      if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
        return parsed.toString()
      }
    } catch {
      // Ignore malformed URLs and inspect the next match.
    }
  }
  return ''
}

function getTikTokActionTail(input) {
  const source = String(input || '')
  const match = source.match(/https?:\/\/[^\s<>"']+/i)
  if (!match) return ''
  return source.slice(match.index + match[0].length).trim()
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  const total = Math.ceil(seconds)
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0')
}

function terminalProgress(label, percent, elapsedSeconds, etaSeconds, detail = '') {
  const pct = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)).toFixed(1) + '%' : '--'
  const line = '[TikTok] ' + label + ' | ' + pct +
    ' | berjalan ' + formatDuration(elapsedSeconds) +
    ' | sisa ' + formatDuration(etaSeconds) +
    (detail ? ' | ' + detail : '')
  // A carriage return updates the same terminal line; periodic updates reflect
  // bytes/FFmpeg timestamps from the actual process, not a decorative animation.
  process.stdout.write('\r' + line + ' '.repeat(Math.max(0, 12)))
}

function runFfmpeg(args, { durationSeconds = 0, label = 'Konversi MP4', range = [65, 85] } = {}) {
  setCurrentJobRange(range[0], range[1], label)
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const child = spawn('ffmpeg', [...args.slice(0, -1), '-progress', 'pipe:1', '-nostats', args[args.length - 1]], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    let stdoutBuffer = ''
    let lastPercent = -1

    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString()
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() || ''
      for (const line of lines) {
        const match = line.match(/^out_time_(?:ms|us)=(\d+)$/)
        if (!match || !(durationSeconds > 0)) continue
        const currentSeconds = Number(match[1]) / 1000000
        const percent = Math.min(99.9, currentSeconds / durationSeconds * 100)
        if (percent - lastPercent < 0.5 && percent < 99) continue
        lastPercent = percent
        const elapsed = (Date.now() - startedAt) / 1000
        const rate = currentSeconds / Math.max(elapsed, 0.1)
        const eta = rate > 0 ? Math.max(0, (durationSeconds - currentSeconds) / rate) : NaN
        terminalProgress(label, percent, elapsed, eta, 'FFmpeg')
        reportCurrentJobFraction(percent / 100, label)
      }
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-4000)
    })
    child.once('error', error => {
      process.stdout.write('\n')
      reject(error)
    })
    child.once('close', code => {
      const elapsed = (Date.now() - startedAt) / 1000
      process.stdout.write('\r[TikTok] ' + label + (code === 0 ? ' | 100.0% | selesai dalam ' : ' | GAGAL setelah ') + formatDuration(elapsed) + '                    \n')
      if (code === 0) { reportCurrentJobFraction(1, label); return resolve() }
      reject(new Error('FFmpeg gagal (kode ' + code + '): ' + (stderr.trim() || 'output MP4 tidak dapat dibuat')))
    })
  })
}

// MP4 faststart = box moov muncul sebelum mdat, sehingga WA bisa mulai
// memutar sebelum file utuh terunduh. Cek murah dari header box saja.
async function detectMp4Faststart(filePath) {
  let handle
  try {
    handle = await fsp.open(filePath, 'r')
    const header = Buffer.alloc(16)
    let offset = 0
    for (let i = 0; i < 64; i++) {
      const { bytesRead } = await handle.read(header, 0, 16, offset)
      if (bytesRead < 8) return false
      let size = header.readUInt32BE(0)
      const type = header.toString('ascii', 4, 8)
      if (type === 'moov') return true
      if (type === 'mdat') return false
      if (size === 1) {
        if (bytesRead < 16) return false
        size = Number(header.readBigUInt64BE(8))
      } else if (size === 0) {
        return false
      }
      if (!Number.isFinite(size) || size < 8) return false
      offset += size
    }
    return false
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function inspectVideoFile(filePath, { stage = 'Memeriksa format video' } = {}) {
  updateCurrentJob({ stage, percent: 62 })
  let output = ''
  let errorOutput = ''
  await new Promise((resolve, reject) => {
    const child = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries',
      'format=duration,format_name,bit_rate:' +
      'stream=codec_type,codec_name,width,height,pix_fmt,profile,level,' +
      'avg_frame_rate,r_frame_rate,bit_rate,channels,channel_layout,sample_rate:' +
      'stream_side_data=rotation:stream_tags=rotate',
      '-of', 'json', filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('ffprobe timeout saat memeriksa file TikTok.'))
    }, 20000)
    child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-40000) })
    child.stderr.on('data', chunk => { errorOutput = (errorOutput + chunk.toString()).slice(-3000) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error('Metadata video TikTok tidak valid: ' + (errorOutput.trim() || 'ffprobe gagal').slice(-400)))
      else resolve()
    })
  })
  let data
  try { data = JSON.parse(output) } catch { throw new Error('Metadata video TikTok bukan JSON yang valid.') }
  const video = (data.streams || []).find(stream => stream.codec_type === 'video')
  const duration = Number(data.format?.duration)
  if (!video || !video.codec_name || !(Number(video.width) > 0) || !(Number(video.height) > 0) || !(duration > 0)) {
    throw new Error('File provider bukan video utuh yang bisa diputar (stream video/durasi tidak ditemukan).')
  }
  const audio = (data.streams || []).find(stream => stream.codec_type === 'audio')
  const rotationEntry = (video.side_data_list || []).find(entry => entry.rotation !== undefined)
  const formatName = String(data.format?.format_name || '')
  const isMp4 = /(^|,)mp4(,|$)|(^|,)mov(,|$)/.test(formatName)
  return {
    duration,
    width: Number(video.width),
    height: Number(video.height),
    codec: video.codec_name,
    pixFmt: String(video.pix_fmt || ''),
    profile: String(video.profile || ''),
    level: Number(video.level) || null,
    fps: parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate),
    bitRate: Number(video.bit_rate) || Number(data.format?.bit_rate) || null,
    rotation: Number(rotationEntry?.rotation ?? video.tags?.rotate) || 0,
    audioCodec: audio?.codec_name || null,
    audioChannels: Number(audio?.channels) || 0,
    audioChannelLayout: String(audio?.channel_layout || ''),
    audioSampleRate: Number(audio?.sample_rate) || 0,
    formatName,
    faststart: isMp4 ? await detectMp4Faststart(filePath) : false
  }
}

async function verifyFirstVideoFrame(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-xerror', '-i', filePath,
      '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-'
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Validasi frame awal TikTok melewati 20 detik.'))
    }, 20000)
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error('Sumber TikTok memiliki paket video rusak/tidak memiliki frame yang dapat didekode: ' + (stderr.trim() || 'FFmpeg gagal membaca frame awal').slice(-500)))
    })
  })
}

async function getMediaDuration(filePath) {
  return new Promise(resolve => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath
    ], { stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk.toString() })
    child.once('error', () => resolve(0))
    child.once('close', code => {
      const duration = Number(output.trim())
      resolve(code === 0 && Number.isFinite(duration) && duration > 0 ? duration : 0)
    })
  })
}

async function downloadVideoFile(url, destination, { timeoutMs = 60000, reportProgress = true } = {}) {
  // Unduhan paralel saat membandingkan kandidat tidak melaporkan persen
  // per-file (akan saling menimpa); tahap panel dipegang pemanggil.
  if (reportProgress) setCurrentJobRange(20, 60, 'Mengunduh video')
  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: timeoutMs,
    maxRedirects: 5,
    maxContentLength: MAX_VIDEO_BYTES,
    maxBodyLength: MAX_VIDEO_BYTES,
    headers: {
      'user-agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36',
      referer: 'https://www.tikwm.com/',
      accept: 'video/mp4,video/*,application/octet-stream,*/*'
    }
  })

  const contentType = String(response.headers['content-type'] || '').toLowerCase()
  if (contentType.includes('text/html') || contentType.includes('text/plain') || contentType.includes('application/json') || contentType.includes('application/xml')) {
    response.data.destroy()
    throw new Error('Provider mengembalikan teks/halaman error (' + contentType + '), bukan file video.')
  }

  let bytes = 0
  const startedAt = Date.now()
  const contentLength = Number(response.headers['content-length']) || 0
  let lastUpdate = 0
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length
      if (bytes > MAX_VIDEO_BYTES) {
        return callback(new Error('Video melebihi batas aman 150 MB.'))
      }
      const now = Date.now()
      if (now - lastUpdate >= 500) {
        lastUpdate = now
        const elapsed = (now - startedAt) / 1000
        const speed = bytes / Math.max(elapsed, 0.1)
        const percent = contentLength > 0 ? bytes / contentLength * 100 : NaN
        const eta = contentLength > bytes && speed > 0 ? (contentLength - bytes) / speed : NaN
        const detail = (bytes / 1024 / 1024).toFixed(2) + ' MB' +
          (contentLength > 0 ? ' / ' + (contentLength / 1024 / 1024).toFixed(2) + ' MB' : '') +
          ' @ ' + (speed / 1024 / 1024).toFixed(2) + ' MB/s'
        if (reportProgress) {
          terminalProgress('Unduh video', percent, elapsed, eta, detail)
          if (contentLength > 0) reportCurrentJobFraction(bytes / contentLength, 'Mengunduh video')
          else updateCurrentJob({ stage: 'Mengunduh video' })
        }
      }
      callback(null, chunk)
    }
  })

  await pipeline(response.data, limiter, fs.createWriteStream(destination))
  if (reportProgress) {
    reportCurrentJobFraction(1, 'Mengunduh video')
    const downloadElapsed = (Date.now() - startedAt) / 1000
    process.stdout.write('\r[TikTok] Unduh video | 100.0% | selesai dalam ' + formatDuration(downloadElapsed) + '                    \n')
  }
  const info = await fsp.stat(destination)
  if (info.size < 4096) throw new Error('File video terlalu kecil atau tidak lengkap.')
  if (info.size > MAX_VIDEO_BYTES) throw new Error('File video melebihi batas aman 150 MB.')
  const detected = await fileTypeFromFile(destination)
  if (!detected?.mime?.startsWith('video/')) {
    throw new Error('Data CDN TikTok bukan kontainer video yang dikenali (signature ' + String(detected?.mime || 'tidak terdeteksi') + '). URL media bisa kedaluwarsa atau provider mengirim data rusak.')
  }
  return info.size
}

// Siapkan MP4 WhatsApp-aman secepat mungkin. Sumber TikTok umumnya sudah
// h264/yuv420p/AAC dalam MP4: file seperti itu TIDAK dirender ulang —
// dikirim apa adanya (copy, bila faststart) atau di-remux -c copy
// +faststart (hitungan detik). Audio non-AAC/layout aneh hanya audionya
// yang di-encode ulang. Transcode video penuh hanya untuk codec bukan
// h264, pix_fmt bukan 420, dimensi ganjil, fps>60, rotasi, sisi >1920,
// atau user meminta resolusi lain lewat menu kualitas.
function audioEncodeArgs(sourceInfo) {
  const channels = Number(sourceInfo?.audioChannels) || 0
  return musicAudioArgs(channels)
}

// Normalisasi audio ke AAC stereo 48kHz. channelmap memetakan kanal
// berdasarkan INDEKS, bukan nama layout: layout aneh seperti
// "2 channels (SL+SR)" membuat aresample/pan/encoder AAC abort
// ("Input channel layout ... is not supported"), channelmap lolos.
function musicAudioArgs(channels) {
  const map = Number(channels) >= 2 ? 'channelmap=0|1:stereo,' : 'channelmap=0|0:stereo,'
  return [
    '-af', map + 'aresample=48000:async=1:first_pts=0',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ac', '2',
    '-ar', '48000'
  ]
}

async function probeAudioChannels(filePath) {
  return new Promise(resolve => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=channels',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath
    ], { stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(2) }, 10000)
    child.stdout.on('data', chunk => { output += chunk.toString() })
    child.once('error', () => { clearTimeout(timer); resolve(2) })
    child.once('close', () => {
      clearTimeout(timer)
      const channels = Number(output.trim())
      resolve(Number.isFinite(channels) && channels > 0 ? channels : 2)
    })
  })
}

async function normalizeVideoToMp4(input, output, knownInfo = null, targetResolution = null, { forceTranscode = false } = {}) {
  const sourceInfo = knownInfo || await inspectVideoFile(input)
  const nativeResolution = Math.floor(Math.min(sourceInfo.width, sourceInfo.height))
  const requestedResolution = Number(targetResolution) > 0
    ? Math.floor(Number(targetResolution))
    : nativeResolution
  const availableQualities = getTikTokOutputQualities(sourceInfo.width, sourceInfo.height)
  if (!availableQualities.includes(requestedResolution)) {
    throw new Error(
      'Resolusi ' + requestedResolution + 'p tidak tersedia pada sumber ini. Pilihan: ' +
      availableQualities.map(value => value + 'p').join(', ')
    )
  }

  const decision = forceTranscode
    ? { mode: 'transcode', reason: 'fallback setelah fast-path gagal verifikasi' }
    : decideTikTokOutput(sourceInfo, requestedResolution === nativeResolution ? null : requestedResolution)
  const durationSeconds = sourceInfo.duration || await getMediaDuration(input)
  console.log(
    '[TikTok] Keputusan output:', decision.mode, '-', decision.reason,
    '(' + sourceInfo.codec + ' ' + sourceInfo.width + 'x' + sourceInfo.height +
    (sourceInfo.pixFmt ? ' ' + sourceInfo.pixFmt : '') +
    (sourceInfo.fps ? ' ' + Math.round(sourceInfo.fps) + 'fps' : '') +
    ', audio ' + (sourceInfo.audioCodec || 'tidak ada') + ')'
  )

  try {
    if (decision.mode === 'copy') {
      updateCurrentJob({ stage: 'Menyiapkan MP4 (tanpa render ulang)', percent: 85 })
      const buffer = await fsp.readFile(input)
      if (buffer.length < 4096 || buffer.length > MAX_VIDEO_BYTES) {
        throw new Error('File MP4 sumber tidak valid atau melebihi batas 150 MB.')
      }
      await verifyFirstVideoFrame(input)
      return {
        buffer,
        size: buffer.length,
        mode: 'copy',
        width: sourceInfo.width,
        height: sourceInfo.height,
        duration: sourceInfo.duration,
        qualityResolution: requestedResolution
      }
    }

    const baseArgs = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a?'
    ]
    let modeArgs
    let label
    if (decision.mode === 'remux') {
      label = 'Menyiapkan MP4 (tanpa render ulang)'
      modeArgs = ['-c', 'copy']
    } else if (decision.mode === 'transcode-audio') {
      label = 'Menyiapkan MP4 (tanpa render ulang)'
      modeArgs = ['-c:v', 'copy', ...audioEncodeArgs(sourceInfo)]
    } else {
      label = 'Render ulang MP4 ' + requestedResolution + 'p'
      const longSide = Math.max(sourceInfo.width, sourceInfo.height)
      const shortSide = Math.min(sourceInfo.width, sourceInfo.height)
      // Batasi sisi terpanjang 1920 tanpa upscale: target efektif adalah
      // sisi pendek terbesar yang masih membuat sisi panjang <=1920.
      const cappedShortSide = longSide > 1920
        ? Math.max(2, Math.floor(shortSide * 1920 / longSide / 2) * 2)
        : shortSide
      const effectiveResolution = Math.min(requestedResolution, cappedShortSide)
      const needsScale = effectiveResolution !== shortSide ||
        sourceInfo.width % 2 !== 0 || sourceInfo.height % 2 !== 0
      const filters = []
      if (needsScale) filters.push(getTikTokScaleFilter(sourceInfo.width, sourceInfo.height, effectiveResolution))
      else filters.push('setsar=1', 'format=yuv420p')
      if (sourceInfo.fps > 60.5) filters.push('fps=60')
      const outLong = Math.round(longSide * effectiveResolution / shortSide)
      const levelArgs = (outLong <= 1280 || (outLong <= 1920 && (sourceInfo.fps || 30) <= 30.5))
        ? ['-level:v', '4.1']
        : []
      modeArgs = [
        '-vf', filters.join(','),
        '-c:v', 'libx264',
        '-preset', TRANSCODE_PRESET,
        '-threads:v', TRANSCODE_THREADS,
        '-crf', TRANSCODE_CRF,
        '-profile:v', 'high',
        ...levelArgs,
        '-pix_fmt', 'yuv420p',
        ...(sourceInfo.audioCodec ? audioEncodeArgs(sourceInfo) : ['-an'])
      ]
    }

    await runFfmpeg([
      ...baseArgs,
      ...modeArgs,
      '-movflags', '+faststart',
      '-sn', '-dn',
      output
    ], { durationSeconds, label })

    const info = await fsp.stat(output)
    if (info.size < 4096) throw new Error('Hasil penyiapan MP4 tidak lengkap.')
    if (info.size > MAX_VIDEO_BYTES) throw new Error('Hasil video melebihi batas pengiriman 150 MB.')

    const buffer = await fsp.readFile(output)
    if (!buffer.subarray(0, 32).includes(Buffer.from('ftyp'))) {
      throw new Error('Struktur kontainer hasil bukan MP4.')
    }
    // Verifikasi hasil akhir sebelum dikirim ke WA: h264 + yuv420p +
    // audio AAC/tidak ada + frame awal bisa didekode. Fast-path yang
    // gagal verifikasi jatuh ke transcode penuh sekali, bukan gagal total.
    const outputInfo = await inspectVideoFile(output)
    const outputPix = String(outputInfo.pixFmt || '').toLowerCase()
    if (outputInfo.codec !== 'h264' ||
        (outputPix && outputPix !== 'yuv420p' && outputPix !== 'yuvj420p') ||
        (outputInfo.audioCodec && outputInfo.audioCodec !== 'aac')) {
      throw new Error(
        'Hasil MP4 belum aman untuk WhatsApp (' + outputInfo.codec + '/' +
        (outputPix || '?') + '/audio ' + (outputInfo.audioCodec || 'tidak ada') + ').'
      )
    }
    await verifyFirstVideoFrame(output)
    return {
      buffer,
      size: info.size,
      mode: decision.mode,
      width: outputInfo.width,
      height: outputInfo.height,
      duration: outputInfo.duration,
      qualityResolution: requestedResolution
    }
  } catch (error) {
    if (decision.mode !== 'transcode' && !forceTranscode && !isDiskFullError(error)) {
      console.warn(
        '[TikTok] Fast-path ' + decision.mode + ' gagal (' +
        String(error?.message || error).slice(0, 300) +
        '); fallback render ulang penuh sekali.'
      )
      return normalizeVideoToMp4(input, output, sourceInfo, targetResolution, { forceTranscode: true })
    }
    throw error
  }
}

async function downloadToBuffer(url, maxBytes = MAX_VIDEO_BYTES) {
  setCurrentJobRange(20, 60, 'Mengunduh media')
  const response = await axios.get(url, {
    responseType: 'arraybuffer', timeout: 120000, maxRedirects: 5, maxContentLength: maxBytes,
    onDownloadProgress: event => {
      if (event.total > 0) reportCurrentJobFraction(event.loaded / event.total, 'Mengunduh media')
      else updateCurrentJob({ stage: 'Mengunduh media' })
    },
    headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36', referer: 'https://www.tikwm.com/' }
  })
  const buffer = Buffer.from(response.data)
  if (!buffer.length || buffer.length > maxBytes) throw new Error('Media TikTok kosong atau melebihi batas ukuran.')
  reportCurrentJobFraction(1, 'Mengunduh media')
  return buffer
}

// Unduh banyak file dengan konkurensi terbatas, urutan hasil dipertahankan.
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

// Pre-scale foto ke kanvas video 720x1280 sekali dengan sharp. Tanpa ini
// filter scale+pad FFmpeg berjalan di SETIAP frame (30fps) selama render.
// Mengembalikan true bila berhasil; false = pakai file asli + filter lama.
async function prescalePhotoForVideo(inputPath, outputPath) {
  try {
    const { default: sharp } = await import('sharp')
    await sharp(inputPath)
      .rotate()
      .resize(720, 1280, { fit: 'contain', background: { r: 0, g: 0, b: 0 } })
      .jpeg({ quality: 90 })
      .toFile(outputPath)
    return true
  } catch (error) {
    console.warn('[TikTok] Pre-scale foto gagal, memakai filter FFmpeg:', error?.message || error)
    return false
  }
}

const PHOTO_VIDEO_FILTER = 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p'
const PRESCALED_VIDEO_FILTER = 'setsar=1,fps=30,format=yuv420p'
// Audio musik asli memakai musicAudioArgs(kanal) yang sama: normalisasi
// channelmap ke stereo 48kHz agar layout aneh tidak membuat encoder AAC
// abort (kasus SL+SR pada fallback watermark).

async function renderTikTokLivePhotoWithMusic(liveVideoUrl, audioUrl, outputPath) {
  if (!/^https?:\/\//i.test(String(liveVideoUrl || ''))) {
    throw new Error('Klip gerak asli Live Photo tidak tersedia untuk foto ini.')
  }
  const tempDir = await createTikTokTempDir('live-photo-render')
  const liveVideoPath = path.join(tempDir, 'live-photo-video.bin')
  const audioPath = path.join(tempDir, 'original-audio.bin')
  let hasAudio = false
  let duration = 0

  try {
    await downloadVideoFile(liveVideoUrl, liveVideoPath)
    const liveInfo = await inspectVideoFile(liveVideoPath)
    await verifyFirstVideoFrame(liveVideoPath)
    duration = Math.min(liveInfo.duration, 60)

    if (audioUrl) {
      try {
        const audioBuffer = await downloadToBuffer(audioUrl, 30 * 1024 * 1024)
        await fsp.writeFile(audioPath, audioBuffer)
        const audioDuration = await getMediaDuration(audioPath)
        if (audioDuration > 0) {
          hasAudio = true
          duration = Math.min(audioDuration, 60)
        } else {
          console.warn('[TikTok] Audio asli Live Photo tidak dapat dibaca; klip gerak tetap dirender.')
        }
      } catch (error) {
        console.warn('[TikTok] Gagal mengambil musik asli Live Photo:', error?.message || error)
      }
    }

    // Fast-path: klip live yang sudah h264 WA-aman dan tidak perlu di-loop
    // (durasi target <= durasi klip) cukup di-remux copy + audio AAC,
    // tanpa re-encode video. Loop sampai musik selesai tetap transcode.
    const audioChannels = hasAudio ? await probeAudioChannels(audioPath) : 0
    const videoDecision = decideTikTokOutput({ ...liveInfo, audioCodec: null }, null)
    const needsLoop = duration > liveInfo.duration + 0.5
    let renderedFast = false
    if (!needsLoop && videoDecision.mode !== 'transcode') {
      try {
        const fastArgs = [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', liveVideoPath
        ]
        if (hasAudio) fastArgs.push('-i', audioPath)
        fastArgs.push(
          '-t', String(duration),
          '-map', '0:v:0',
          ...(hasAudio ? ['-map', '1:a:0'] : []),
          '-c:v', 'copy',
          ...(hasAudio ? [...musicAudioArgs(audioChannels), '-shortest'] : ['-an']),
          '-movflags', '+faststart',
          outputPath
        )
        await runFfmpeg(fastArgs, {
          durationSeconds: duration,
          label: 'Menyiapkan Live Photo (tanpa render ulang)'
        })
        renderedFast = true
      } catch (error) {
        console.warn('[TikTok] Remux Live Photo gagal, fallback render:', error?.message || error)
      }
    }
    if (!renderedFast) {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-stream_loop', '-1', '-i', liveVideoPath
      ]
      if (hasAudio) args.push('-i', audioPath)
      args.push(
        '-t', String(duration),
        '-map', '0:v:0',
        ...(hasAudio ? ['-map', '1:a:0'] : []),
        '-vf', PHOTO_VIDEO_FILTER,
        '-c:v', 'libx264',
        '-preset', TRANSCODE_PRESET,
        '-threads:v', TRANSCODE_THREADS,
        '-crf', TRANSCODE_CRF,
        '-pix_fmt', 'yuv420p',
        ...(hasAudio ? [...musicAudioArgs(audioChannels), '-shortest'] : ['-an']),
        '-movflags', '+faststart',
        outputPath
      )
      await runFfmpeg(args, { durationSeconds: duration, label: 'Render Live Photo + musik' })
    }
    const info = await fsp.stat(outputPath)
    if (info.size < 4096 || info.size > MAX_VIDEO_BYTES) {
      throw new Error('Hasil video Live Photo tidak valid atau melebihi batas 150 MB.')
    }
    const outputInfo = await inspectVideoFile(outputPath)
    await verifyFirstVideoFrame(outputPath)
    return {
      buffer: await fsp.readFile(outputPath),
      size: info.size,
      duration: outputInfo.duration || duration,
      hasAudio,
      livePhotoDuration: liveInfo.duration
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function renderTikTokPhotoSlideshow(images, audioUrl, slideDurations, outputPath) {
  if (!Array.isArray(images) || images.length < 1) throw new Error('Postingan tidak memiliki foto untuk dijadikan slideshow.')
  if (images.length > MAX_TIKTOK_PHOTOS) throw new Error('Jumlah foto melebihi batas aman ' + MAX_TIKTOK_PHOTOS + ' foto per slideshow.')
  const durations = parseTikTokSlideDurations(slideDurations, images.length)
  const totalDuration = durations.reduce((sum, value) => sum + value, 0)
  const tempDir = await createTikTokTempDir('slideshow')
  const imagePaths = []
  const audioPath = path.join(tempDir, 'original-audio.bin')
  let totalImageBytes = 0
  let hasAudio = false

  try {
    // Foto diunduh paralel terbatas (4 sekaligus) dan audio berjalan
    // bersamaan; jalur lama mengunduh satu-satu secara serial.
    const audioPromise = audioUrl
      ? downloadToBuffer(audioUrl, 30 * 1024 * 1024)
          .then(async audioBuffer => {
            await fsp.writeFile(audioPath, audioBuffer)
            return (await getMediaDuration(audioPath)) > 0
          })
          .catch(error => {
            console.warn('[TikTok] Audio asli slideshow tidak bisa diambil; render dilanjutkan tanpa musik:', error?.message || error)
            return false
          })
      : Promise.resolve(false)

    const downloaded = await mapWithConcurrency(images, 4, async (imageUrl, index) => {
      if (!/^https?:\/\//i.test(String(imageUrl || ''))) throw new Error('URL foto ke-' + (index + 1) + ' tidak valid.')
      const imageBuffer = await downloadToBuffer(imageUrl, 20 * 1024 * 1024)
      const rawPath = path.join(tempDir, 'slide-' + String(index + 1).padStart(2, '0') + '.img')
      await fsp.writeFile(rawPath, imageBuffer)
      const detected = await fileTypeFromFile(rawPath)
      if (!detected?.mime?.startsWith('image/')) {
        throw new Error('File foto ke-' + (index + 1) + ' bukan gambar yang valid.')
      }
      // Pre-scale sekali ke 720x1280; render tinggal encode frame identik.
      const scaledPath = path.join(tempDir, 'slide-' + String(index + 1).padStart(2, '0') + '-720.jpg')
      const prescaled = await prescalePhotoForVideo(rawPath, scaledPath)
      return {
        path: prescaled ? scaledPath : rawPath,
        prescaled,
        bytes: imageBuffer.length
      }
    })
    totalImageBytes = downloaded.reduce((sum, item) => sum + item.bytes, 0)
    if (totalImageBytes > MAX_TIKTOK_PHOTO_BYTES) {
      throw new Error('Total ukuran foto melebihi batas aman 120 MB. Pilih foto lebih sedikit atau gunakan pengambilan foto biasa.')
    }
    for (const item of downloaded) imagePaths.push(item.path)
    const prescaledFlags = downloaded.map(item => item.prescaled)

    hasAudio = await audioPromise
    if (audioUrl && !hasAudio) console.warn('[TikTok] Audio slideshow tidak terbaca; render dilanjutkan tanpa musik.')

    const audioChannels = hasAudio ? await probeAudioChannels(audioPath) : 0
    const args = ['-hide_banner', '-loglevel', 'error', '-y']
    for (let index = 0; index < imagePaths.length; index++) {
      args.push('-loop', '1', '-framerate', '30', '-t', String(durations[index]), '-i', imagePaths[index])
    }
    if (hasAudio) args.push('-stream_loop', '-1', '-i', audioPath)

    const filterParts = imagePaths.map((_, index) =>
      '[' + index + ':v]' +
      (prescaledFlags[index] ? PRESCALED_VIDEO_FILTER : PHOTO_VIDEO_FILTER) +
      '[v' + index + ']'
    )
    filterParts.push(
      imagePaths.map((_, index) => '[v' + index + ']').join('') +
      'concat=n=' + imagePaths.length + ':v=1:a=0[vout]'
    )
    args.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      ...(hasAudio ? ['-map', String(images.length) + ':a:0'] : []),
      '-t', String(totalDuration),
      '-c:v', 'libx264',
      '-preset', TRANSCODE_PRESET,
      '-tune', 'stillimage',
      '-threads:v', TRANSCODE_THREADS,
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      ...(hasAudio ? [...musicAudioArgs(audioChannels), '-shortest'] : ['-an']),
      '-movflags', '+faststart',
      outputPath
    )

    await runFfmpeg(args, { durationSeconds: totalDuration, label: 'Render slideshow ' + images.length + ' foto' })
    const info = await fsp.stat(outputPath)
    if (info.size < 4096 || info.size > MAX_VIDEO_BYTES) {
      throw new Error('Hasil slideshow tidak valid atau melebihi batas video 150 MB.')
    }
    const outputInfo = await inspectVideoFile(outputPath)
    await verifyFirstVideoFrame(outputPath)
    return {
      buffer: await fsp.readFile(outputPath),
      size: info.size,
      duration: outputInfo.duration || totalDuration,
      hasAudio,
      photoCount: images.length,
      durations
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

// A rendered video only counts as moving when its frames actually change.
// A single-frame MP4 source passes ffprobe and the first-frame check, so
// sample two frames apart in time and compare their pixels (raw RGB mean
// absolute difference, not PNG bytes: lossy re-encoding alone shifts a
// few pixel values even when nothing moves).
async function videoHasMotion(filePath, durationSeconds) {
  const duration = Number(durationSeconds)
  if (!Number.isFinite(duration) || duration <= 0.5) return false
  const tempDir = await createTikTokTempDir('motion-check')
  try {
    const frames = []
    for (const at of [Math.max(0.1, duration * 0.2), Math.max(0.2, duration * 0.7)]) {
      const framePath = path.join(tempDir, 'frame-' + frames.length + '.raw')
      await new Promise((resolve, reject) => {
        const child = spawn('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-ss', String(at), '-i', filePath, '-frames:v', '1',
          '-f', 'rawvideo', '-pix_fmt', 'rgb24', framePath
        ], { stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error('Pemeriksaan gerak video melewati 20 detik.'))
        }, 20000)
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-1000) })
        child.once('error', error => { clearTimeout(timer); reject(error) })
        child.once('close', code => {
          clearTimeout(timer)
          if (code === 0) resolve()
          else reject(new Error('Gagal mengambil frame video: ' + stderr.trim().slice(-300)))
        })
      })
      frames.push(await fsp.readFile(framePath))
    }
    // Mean absolute per-byte difference on raw RGB frames: a held still
    // image re-encoded by x264 measures ~0.001, real motion measures >10,
    // so a threshold of 1.0 separates still from moving with wide margin.
    // (PNG byte comparison is too strict: lossy re-encoding alone changes
    // a few pixel values even when nothing moves.)
    if (frames[0].length !== frames[1].length) return true
    let total = 0
    for (let index = 0; index < frames[0].length; index++) {
      total += Math.abs(frames[0][index] - frames[1][index])
    }
    return total / frames[0].length >= 1.0
  } catch (error) {
    // Fail open: a broken motion check must not block sending a Live
    // Photo clip that was already rendered.
    console.warn('[TikTok] Pemeriksaan gerak video gagal, hasil tetap dikirim:', error?.message || error)
    return true
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

// Still photo -> video: the photo is held completely still for the whole
// duration plus the original audio — no zoom, pan, Ken Burns or any other
// motion effect, exactly as the owner asked (gambar + musik saja). This is
// honestly labelled as a still photo in the caption, never as an original
// Live Photo clip.
async function renderTikTokStillPhotoVideo(imageUrl, audioUrl, outputPath, requestedDurationSeconds = 0) {
  if (!/^https?:\/\//i.test(String(imageUrl || ''))) {
    throw new Error('URL foto TikTok tidak tersedia untuk dijadikan video.')
  }
  const tempDir = await createTikTokTempDir('still-photo-render')
  const imagePath = path.join(tempDir, 'still-photo.img')
  const audioPath = path.join(tempDir, 'original-audio.bin')
  let hasAudio = false
  let duration = 0

  try {
    // Foto dan audio diunduh bersamaan, bukan serial.
    const audioPromise = audioUrl
      ? downloadToBuffer(audioUrl, 30 * 1024 * 1024)
          .then(async audioBuffer => {
            await fsp.writeFile(audioPath, audioBuffer)
            return getMediaDuration(audioPath)
          })
          .catch(error => {
            console.warn('[TikTok] Gagal mengambil musik asli foto diam:', error?.message || error)
            return 0
          })
      : Promise.resolve(0)
    const imageBuffer = await downloadToBuffer(imageUrl, 20 * 1024 * 1024)
    await fsp.writeFile(imagePath, imageBuffer)
    const detected = await fileTypeFromFile(imagePath)
    if (!detected?.mime?.startsWith('image/')) {
      throw new Error('File foto TikTok bukan gambar yang valid.')
    }
    const scaledPath = path.join(tempDir, 'still-photo-720.jpg')
    const prescaled = await prescalePhotoForVideo(imagePath, scaledPath)
    const renderImagePath = prescaled ? scaledPath : imagePath

    const audioDuration = await audioPromise
    if (audioDuration > 0) {
      hasAudio = true
      duration = Math.min(audioDuration, 60)
    }
    if (!duration) {
      const requested = Number(requestedDurationSeconds)
      duration = Number.isFinite(requested) && requested >= 1
        ? Math.min(requested, 60)
        : 5
    }

    const audioChannels = hasAudio ? await probeAudioChannels(audioPath) : 0
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-loop', '1', '-framerate', '30', '-t', String(duration), '-i', renderImagePath
    ]
    if (hasAudio) args.push('-i', audioPath)
    args.push(
      '-map', '0:v:0',
      ...(hasAudio ? ['-map', '1:a:0'] : []),
      // No zoompan / Ken Burns / pan: the still image is only scaled and
      // padded to 720x1280 and held as-is, so every frame is identical.
      '-vf', prescaled ? PRESCALED_VIDEO_FILTER : PHOTO_VIDEO_FILTER,
      '-c:v', 'libx264',
      '-preset', TRANSCODE_PRESET,
      '-tune', 'stillimage',
      '-threads:v', TRANSCODE_THREADS,
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      ...(hasAudio ? [...musicAudioArgs(audioChannels), '-shortest'] : ['-an']),
      '-movflags', '+faststart',
      outputPath
    )
    await runFfmpeg(args, { durationSeconds: duration, label: 'Render foto diam + musik (tanpa efek)' })
    const info = await fsp.stat(outputPath)
    if (info.size < 4096 || info.size > MAX_VIDEO_BYTES) {
      throw new Error('Hasil video foto diam tidak valid atau melebihi batas 150 MB.')
    }
    const outputInfo = await inspectVideoFile(outputPath)
    await verifyFirstVideoFrame(outputPath)
    return {
      buffer: await fsp.readFile(outputPath),
      size: info.size,
      duration: outputInfo.duration || duration,
      hasAudio
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function sendTikTokSinglePhotoVideo(conn, m, {
  liveVideoUrl, imageUrl, audioUrl, title, author, photoIndex = 1, photoCount = 1, durationSeconds = 0
}) {
  const tempDir = await createTikTokTempDir('live-photo-output')
  const outputPath = path.join(tempDir, 'tiktok-live-photo.mp4')
  try {
    let rendered = null
    let mode = 'live'
    if (liveVideoUrl) {
      try {
        const liveRendered = await renderTikTokLivePhotoWithMusic(liveVideoUrl, audioUrl, outputPath)
        // A single-frame MP4 source passes ffprobe and the first-frame
        // check, so verify the rendered output actually moves before
        // sending it as a Live Photo video.
        const moves = await videoHasMotion(outputPath, liveRendered.duration)
        if (moves) {
          rendered = liveRendered
        } else {
          console.warn('[TikTok] Klip Live Photo foto ke-' + photoIndex + ' ternyata diam; fallback ke foto diam + musik (tanpa efek).')
        }
      } catch (error) {
        console.warn('[TikTok] Render Live Photo foto ke-' + photoIndex + ' gagal, fallback ke foto diam + musik (tanpa efek):', error?.message || error)
      }
    }
    if (!rendered) {
      if (!imageUrl) {
        throw new Error('Foto ini tidak memiliki klip gerak Live Photo asli dan URL foto diamnya tidak tersedia, jadi tidak ada bahan untuk dijadikan video.')
      }
      mode = 'still'
      rendered = await renderTikTokStillPhotoVideo(imageUrl, audioUrl, outputPath, durationSeconds)
    }
    const isLive = mode === 'live'
    const videoCaption = [
      isLive ? '🎞️ *ALVARETH TIKTOK LIVE PHOTO*' : '🖼️ *ALVARETH TIKTOK FOTO → VIDEO*',
      '',
      isLive
        ? '✅ *Klip gerak asli berhasil dijadikan video*'
        : '✅ *Foto diam berhasil dijadikan video (tanpa efek)*',
      '',
      '🖼️ *Foto:* ' + photoIndex + ' dari ' + photoCount,
      '📝 *Judul:* ' + String(title || 'TikTok Photo Post'),
      '👤 *Kreator:* ' + String(author || 'Unknown'),
      '⏱️ *Durasi:* ' + Math.round(rendered.duration) + ' detik',
      isLive
        ? '🔁 Gerakan asli Live Photo diulang sampai musik selesai.'
        : '🖼️ Foto tampil diam selama video berjalan, tanpa efek zoom atau gerakan (bukan klip Live Photo asli).',
      rendered.hasAudio
        ? '🎵 Musik asli diputar satu kali tanpa restart.'
        : (isLive
          ? '🔇 Musik asli tidak tersedia; klip Live Photo tetap bergerak.'
          : '🔇 Musik asli tidak tersedia; video dibuat tanpa suara.'),
      '',
      '✨ _Downloaded by Alvareth Bot_ ✨'
    ].join('\n')
    updateCurrentJob({ stage: 'Mengirim hasil', percent: 90 })
    await sendMessageWithReconnect(conn, m.chat, {
      video: rendered.buffer,
      mimetype: 'video/mp4',
      fileName: safeFilename(title + (isLive ? '-live-photo-' : '-foto-video-') + photoIndex),
      caption: videoCaption
    }, { quoted: m, noAlvarethPreview: true })
    return { ...rendered, mode }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
async function sendTikTokPhotoAlbum(conn, m, { images, title, author }) {
  if (!Array.isArray(images) || !images.length) throw new Error('Foto asli TikTok tidak tersedia.')
  if (images.length > MAX_TIKTOK_PHOTOS) throw new Error('Jumlah foto melebihi batas pengiriman aman.')
  const caption = [
    '📷 *ALVARETH TIKTOK PHOTO DOWNLOADER*',
    '',
    '✅ *Semua foto berhasil diambil*',
    '',
    '📝 *Judul:* ' + String(title || 'TikTok Photo Post'),
    '👤 *Kreator:* ' + String(author || 'Unknown'),
    '🖼️ *Jumlah foto:* ' + images.length,
    '',
    '✨ _Downloaded by Alvareth Bot_ ✨'
  ].join('\n')
  if (images.length === 1) {
    await sendMessageWithReconnect(conn, m.chat, {
      image: { url: images[0] },
      caption
    }, { quoted: m, noAlvarethPreview: true })
    return
  }
  const imageMessages = images.map((image, index) => ({
    image: { url: image },
    caption: index === 0 ? caption : ''
  }))
  updateCurrentJob({ stage: 'Mengirim album foto', percent: 90 })
  await sendMessageWithReconnect(conn, m.chat, { album: imageMessages }, { quoted: m, noAlvarethPreview: true })
}

async function sendTikTokPhotoPostMenu(conn, m, { url, images, liveVideos = [], usedPrefix }) {
  const livePhotoCount = liveVideos.filter(Boolean).length
  const rows = [{
    header: '',
    title: '1. Ambil semua foto',
    description: 'Kirim semua ' + images.length + ' foto asli',
    id: usedPrefix + 'ttphotoall ' + url
  }]

  if (images.length === 1) {
    // Satu foto saja: tidak ada yang perlu dipilih dan tidak ada "semua"
    // yang perlu digabung — tombolnya langsung "Jadikan Video" untuk foto
    // satu-satunya itu (ttfoto2video ... 1), tanpa menu pilih foto.
    rows.push({
      header: '',
      title: '2. Jadikan Video',
      description: 'Foto ini dijadikan video (gambar + musik asli, tanpa efek)',
      id: usedPrefix + 'ttfoto2video ' + url + ' 1'
    })
  } else {
    rows.push({
      header: '',
      title: '2. Pilih satu foto untuk dijadikan video',
      description: 'Foto Live Photo memakai klip gerak asli; foto diam dijadikan video tanpa efek',
      id: usedPrefix + 'ttfotopilih ' + url
    }, {
      header: '',
      title: '3. Semua foto → video',
      description: 'Gabungkan semua foto menjadi satu slideshow',
      id: usedPrefix + 'ttslideshow ' + url
    })
  }

  const livePhotoStatus = livePhotoCount > 0
    ? '🎞️ Live Photo terdeteksi: ' + livePhotoCount + ' klip gerak asli. Foto biasa tetap bisa dijadikan video (gambar + musik asli, tanpa efek).'
    : 'ℹ️ Klip gerak Live Photo belum terbaca. Foto biasa tetap bisa dijadikan video (gambar + musik asli, tanpa efek) lewat menu "Pilih satu foto" atau slideshow.'
  await sendMessageWithReconnect(conn, m.chat, {
    text: 'Pilih tindakan untuk postingan foto TikTok (' + images.length + ' foto).\n\n' + livePhotoStatus,
    footer: global.namebot || 'Alvareth Bot',
    optionText: 'Pilih Aksi',
    optionTitle: '📷 Menu Foto TikTok',
    offerText: global.namebot || 'Alvareth Bot',
    offerCode: global.namebot || 'Alvareth Bot',
    offerUrl: global.botLink || 'https://spoo.me/Alvareth-Bot',
    offerExpiration: Date.now() + 86400000,
    nativeFlow: [{
      text: 'Pilih aksi foto',
      sections: [{ title: 'Aksi foto TikTok', rows }],
      icon: 'image'
    }],
    interactiveAsTemplate: false
  }, { quoted: m, noAlvarethPreview: true })
}

async function sendTikTokSlideshowDurationMenu(conn, m, { url, usedPrefix }) {
  const rows = [1, 2, 3, 5, 10].map(seconds => ({
    header: '',
    title: seconds + ' detik per foto',
    description: 'Setiap foto tampil ' + seconds + ' detik',
    id: usedPrefix + 'ttslideshow ' + url + ' ' + seconds
  }))
  rows.push({
    header: '',
    title: 'Durasi custom per foto',
    description: 'Atur durasi foto satu per satu',
    id: usedPrefix + 'ttslideshowcustom ' + url
  })
  await sendMessageWithReconnect(conn, m.chat, {
    text: 'Pilih durasi setiap slide. Contoh: 2 detik berarti foto berganti setiap 2 detik.',
    footer: global.namebot || 'Alvareth Bot',
    optionText: 'Pilih Durasi',
    optionTitle: '⏱️ Durasi Slideshow TikTok',
    offerText: global.namebot || 'Alvareth Bot',
    offerCode: global.namebot || 'Alvareth Bot',
    offerUrl: global.botLink || 'https://spoo.me/Alvareth-Bot',
    offerExpiration: Date.now() + 86400000,
    nativeFlow: [{
      text: 'Pilih durasi',
      sections: [{ title: 'Durasi per slide', rows }],
      icon: 'video'
    }],
    interactiveAsTemplate: false
  }, { quoted: m, noAlvarethPreview: true })
}

async function sendTikTokVideoQualityMenu(conn, m, menuOptions) {
  const buttons = buildTikTokVideoMenuButtons(menuOptions)
  if (!buttons.length) return

  await sendMessageWithReconnect(conn, m.chat, {
    text: 'Video sudah dikirim pada resolusi tertinggi yang tersedia. Pilih kualitas lain jika ingin merender ulang.',
    footer: global.namebot || 'Alvareth Bot',
    nativeFlow: buttons,
    interactiveAsTemplate: false
  }, { quoted: m, noAlvarethPreview: true })
}

// Pesan salin caption tersendiri untuk pratinjau postingan foto.
async function sendTikTokCaptionCopyButton(conn, m, title) {
  const captionCopy = buildTikTokCaptionCopy(title)
  if (!captionCopy) return
  const active = await waitForActiveConnection(conn)
  const msg = generateWAMessageFromContent(m.chat, {
    viewOnceMessage: {
      message: {
        interactiveMessage: proto.Message.InteractiveMessage.create({
          body: proto.Message.InteractiveMessage.Body.create({
            text: '📝 *Caption TikTok*\n\n' + captionCopy.displayText
          }),
          footer: proto.Message.InteractiveMessage.Footer.create({
            text: global.namebot || 'Alvareth Bot'
          }),
          nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
            buttons: [buildTikTokCaptionCopyButton(captionCopy.copyText)]
          })
        })
      }
    }
  }, {})
  await active.relayMessage(m.chat, msg.message, { messageId: msg.key.id })
}

async function sendTikTokSlideshowInstructions(conn, m, { url, imageCount, usedPrefix }) {
  await sendMessageWithReconnect(conn, m.chat, {
    text: [
      'Atur durasi setiap foto dengan mengirim perintah:',
      '',
      usedPrefix + 'ttslideshowcustom ' + url + ' 2,3,1,4',
      '',
      'Ganti angka sesuai urutan foto. Contoh di atas berarti foto 1 tampil 2 detik, foto 2 tampil 3 detik, foto 3 tampil 1 detik, dan foto 4 tampil 4 detik.',
      '',
      'Jumlah angka harus sama dengan jumlah foto (' + imageCount + '). Setiap durasi 1–60 detik dan total slideshow maksimal 300 detik.'
    ].join('\n')
  }, { quoted: m, noAlvarethPreview: true })
}

async function sendPhotoToVideoActionMenus(conn, m, { url, images, liveVideos = [], usedPrefix }) {
  if (!Array.isArray(images) || !images.length) {
    await sendMessageWithReconnect(conn, m.chat, {
      text: 'Foto pada postingan TikTok tidak tersedia.'
    }, { quoted: m, noAlvarethPreview: true })
    return
  }

  const rowsPerMenu = 10
  for (let offset = 0; offset < images.length; offset += rowsPerMenu) {
    const pageIndexes = images.map((_image, index) => index).slice(offset, offset + rowsPerMenu)
    const end = offset + pageIndexes.length
    const rows = pageIndexes.map(index => {
      const hasMotion = Boolean(liveVideos[index])
      return {
        header: '',
        title: (hasMotion ? '🎞️ Live Photo ' : '🖼️ Foto ') + (index + 1) + ' → Video',
        description: hasMotion
          ? 'Klip gerak asli tersedia; ulangi sampai musik selesai'
          : 'Foto diam dijadikan video (gambar + musik asli, tanpa efek)',
        id: usedPrefix + 'ttfoto2video ' + url + ' ' + (index + 1)
      }
    })
    try {
      await sendMessageWithReconnect(conn, m.chat, {
        text: 'Pilih foto yang ingin dijadikan video. Foto Live Photo memakai klip gerak asli; foto biasa dijadikan video tanpa efek, hanya gambar + musik asli.',
        footer: global.namebot || 'Alvareth Bot',
        optionText: 'Pilih Foto',
        optionTitle: '🎞️ Pilih Foto → Video',
        offerText: global.namebot || 'Alvareth Bot',
        offerCode: global.namebot || 'Alvareth Bot',
        offerUrl: global.botLink || 'https://spoo.me/Alvareth-Bot',
        offerExpiration: Date.now() + 86400000,
        nativeFlow: [{
          text: 'Pilih foto',
          sections: [{
            title: 'Foto ' + (offset + 1) + '–' + end,
            rows
          }],
          icon: 'video'
        }],
        interactiveAsTemplate: false
      }, { quoted: m, noAlvarethPreview: true })
    } catch (error) {
      console.warn('[TikTok] Gagal mengirim menu Live Photo:', error?.message || error)
    }
  }
}
async function cleanupStaleTikTokTemps(root = os.tmpdir()) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  let entries = []
  try { entries = await fsp.readdir(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^alvareth-tiktok(?:-[a-z0-9-]+)?-[a-z0-9]+$/i.test(entry.name)) continue
    const candidate = path.join(root, entry.name)
    try {
      const info = await fsp.stat(candidate)
      if (info.mtimeMs < cutoff) {
        await fsp.rm(candidate, { recursive: true, force: true })
        console.log('[TikTok] Membersihkan direktori sementara tertinggal:', candidate)
      }
    } catch {}
  }
}

function getTikTokTempRoot() {
  const configuredRoot = String(process.env.ALVARETH_TIKTOK_TMPDIR || '').trim()
  return path.resolve(configuredRoot || os.tmpdir())
}

async function createTikTokTempDir(prefix = 'job') {
  const root = getTikTokTempRoot()
  await fsp.mkdir(root, { recursive: true })
  await cleanupStaleTikTokTemps(root)
  const freeBytes = await availableDiskBytes(root)
  if (freeBytes < 64 * 1024 * 1024) {
    throw new Error('Ruang penyimpanan sementara TikTok kurang dari 64 MB. Kosongkan disk hosting atau atur ALVARETH_TIKTOK_TMPDIR ke direktori pada volume lain yang masih memiliki ruang.')
  }
  return fsp.mkdtemp(path.join(root, 'alvareth-tiktok-' + prefix + '-'))
}

async function availableDiskBytes(dir) {
  try {
    const info = await fsp.statfs(dir)
    return Number(info.bavail) * Number(info.bsize)
  } catch {
    return Infinity
  }
}

function formatTikTokError(error) {
  const message = String(error?.message || error || 'Unknown error').replace(/\\s+/g, ' ').trim()
  const parts = [message.slice(0, 700)]

  // Axios errors often hide the useful provider response behind a generic
  // "Request failed" message. Preserve status, endpoint and a safe body excerpt.
  const response = error?.response
  if (response) {
    if (response.status) parts.push('HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : ''))
    const requestUrl = response.config?.url || error?.config?.url
    if (requestUrl) {
      try {
        const parsed = new URL(requestUrl, response.config?.baseURL)
        parts.push('endpoint=' + parsed.origin + parsed.pathname)
      } catch {
        parts.push('endpoint=' + String(requestUrl).split('?')[0].slice(0, 180))
      }
    }
    if (response.data !== undefined) {
      let body = typeof response.data === 'string'
        ? response.data
        : JSON.stringify(response.data)
      body = String(body || '').replace(/\\s+/g, ' ').trim()
      if (body) parts.push('body=' + body.slice(0, 350))
    }
  }

  if (error?.code) parts.push('code=' + error.code)
  if (error?.errno !== undefined) parts.push('errno=' + error.errno)
  if (error?.syscall) parts.push('syscall=' + error.syscall)
  if (error?.path) parts.push('path=' + String(error.path).slice(0, 180))
  if (error?.cause?.message && error.cause.message !== error.message) {
    parts.push('cause=' + String(error.cause.message).slice(0, 250))
  }

  const detail = [...new Set(parts.filter(Boolean))].join(' | ')
  if (/no space left on device|enospc|disk quota exceeded|not enough space/i.test(detail)) {
    return 'DISK PENUH (ENOSPC): ' + detail
  }
  if (/missing picture in access unit|no frame!|invalid data found when processing input|ffmpeg gagal/i.test(detail)) {
    return 'FILE VIDEO RUSAK/TIDAK LENGKAP: ' + detail
  }
  if (/bukan kontainer video|signature .*tidak terdeteksi|metadata video tikTok tidak valid|durasi tidak ditemukan/i.test(detail)) {
    return 'FILE VIDEO TIDAK VALID: ' + detail
  }
  return detail || 'Error tidak diketahui'
}

function summarizeTikTokError(error) {
  return formatTikTokError(error)
}
function isDiskFullError(error) {
  return /no space left on device|enospc|disk quota exceeded|not enough space|ruang disk sementara tersisa|penyimpanan server penuh|disk server penuh/i.test(String(error?.message || error))
}

function getTikTokVideoId(input) {
  const value = String(input || '').trim()
  try {
    const url = new URL(value)
    const match = url.pathname.match(/\/(?:video|photo)\/(\d{15,25})(?:\/|$)/i) ||
      url.pathname.match(/\/(\d{15,25})(?:\/|$)/)
    if (match?.[1]) return match[1]
  } catch {}
  // TikTok short links may remain unresolved on hosting networks. The scrape
  // provider can still return the canonical aweme/video ID independently.
  const match = value.match(/(?:video|photo)\/(\d{15,25})(?:[/?#]|$)/i) ||
    value.match(/(?:^|[^0-9])(\d{15,25})(?:[^0-9]|$)/)
  return match?.[1] || ''
}

function decodeTikTokEmbeddedUrl(value) {
  return String(value || '')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u003[aA]/g, ':')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .replace(/\\u0025/g, '%')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/\\u002[bB]/g, '+')
}

async function getTikTokEmbedMediaUrl(sourceUrl, fallbackVideoId = '') {
  const id = getTikTokVideoId(sourceUrl) || String(fallbackVideoId || '').match(/\d{15,25}/)?.[0] || ''
  if (!id) throw new Error('ID video TikTok tidak bisa diambil dari tautan yang sudah di-resolve.')
  const response = await axios.get('https://www.tiktok.com/embed/v2/' + encodeURIComponent(id), {
    timeout: 12000,
    maxRedirects: 5,
    maxContentLength: 5 * 1024 * 1024,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      referer: 'https://www.tiktok.com/'
    }
  })
  const html = decodeTikTokEmbeddedUrl(typeof response.data === 'string' ? response.data : JSON.stringify(response.data))
  const candidates = html.match(/https?:\/\/[^\s"'<>\\]+/g) || []
  for (const raw of candidates) {
    const cleaned = raw.replace(/[),\]}]+$/g, '')
    try {
      const url = new URL(cleaned)
      const host = url.hostname.toLowerCase()
      const isMediaHost = host.includes('tiktokcdn') || host.includes('byteoversea') ||
        host.includes('ibytedtos') || host.includes('muscdn') || host.includes('tiktokv')
      if (isMediaHost && /^https?:$/.test(url.protocol)) return url.toString()
    } catch {}
  }
  throw new Error('Halaman embed TikTok tidak mengandung URL CDN video yang dapat dipakai.')
}

// Probe satu sumber: unduh + ffprobe + frame awal, TANPA render. Render/
// remux hanya dilakukan sekali pada sumber terpilih di akhir, bukan pada
// setiap kandidat seperti jalur lama.
async function probeTikTokSource(url, tempDir, tag, { timeoutMs = 60000, reportProgress = true } = {}) {
  const freeBytes = await availableDiskBytes(tempDir)
  if (freeBytes < 32 * 1024 * 1024) {
    throw new Error('Ruang disk sementara tersisa kurang dari 32 MB. Kosongkan disk atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi yang memiliki ruang lebih besar.')
  }
  const sourcePath = path.join(tempDir, tag + '.bin')
  const fileSize = await downloadVideoFile(url, sourcePath, { timeoutMs, reportProgress })
  updateCurrentJob({ stage: 'Membandingkan kualitas tertinggi', percent: 62 })
  const sourceInfo = await inspectVideoFile(sourcePath, { stage: 'Membandingkan kualitas tertinggi' })
  await verifyFirstVideoFrame(sourcePath)
  return { path: sourcePath, sourceInfo, fileSize }
}

async function getSaveApiTikTokCandidates(sourceUrl) {
  const apiKey = String(process.env.SAVEAPI_KEY || '').trim()
  if (!apiKey || !sourceUrl) return []

  const response = await axios.get('https://api.saveapi.org/v1/download', {
    params: { url: sourceUrl },
    timeout: 15000,
    maxRedirects: 3,
    maxContentLength: 1024 * 1024,
    headers: {
      authorization: 'Bearer ' + apiKey,
      accept: 'application/json'
    }
  })
  const payload = response.data
  if (!payload?.success || String(payload.platform || '').toLowerCase() !== 'tiktok') {
    throw new Error('SaveAPI tidak mengembalikan hasil TikTok yang valid: ' + String(payload?.error?.code || payload?.error?.message || 'respons tidak valid'))
  }

  // Prefer explicit HD renditions, then the service's recommended/source files.
  const formats = Array.isArray(payload.formats) ? payload.formats : []
  const medias = Array.isArray(payload.medias) ? payload.medias : []
  const entries = [...formats, ...medias]
    .filter(item => item && item.type === 'video' && /^https?:\/\//i.test(String(item.url || '')))
    .filter(item => !/mp3|audio/i.test(String(item.format || item.ext || '')))
  const preferred = String(payload.recommended_format || '').toLowerCase()
  entries.sort((a, b) => {
    const score = item => {
      const format = String(item.format || '').toLowerCase()
      const quality = String(item.quality || item.label || '').toLowerCase()
      return (format === preferred ? 1000 : 0) +
        (/1080|\bhd\b|2160|1440/.test(format + ' ' + quality) ? 100 : 0) +
        (Number(item.height) || 0)
    }
    return score(b) - score(a)
  })

  const seen = new Set()
  return entries.filter(item => {
    if (seen.has(item.url)) return false
    seen.add(item.url)
    return true
  }).map((item, index) => {
    // Metadata format (bila provider menyediakannya) dipakai untuk
    // memutuskan perlu-tidaknya unduh pembanding; bitrate provider yang
    // kecil dianggap kbit/detik, yang besar bit/detik.
    const rawBitrate = Number(item.bitrate || item.tbr || item.vbr || 0)
    return {
      label: 'SaveAPI ' + String(item.label || item.quality || item.format || ('varian ' + (index + 1))),
      url: item.url,
      metadata: {
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        fps: Number(item.fps || item.framerate) || 0,
        bitRate: rawBitrate > 0 ? Math.round(rawBitrate < 100000 ? rawBitrate * 1000 : rawBitrate) : null,
        fileSize: Number(item.filesize || item.file_size || item.size) || null
      }
    }
  })
}

async function prepareBestTikTokVideo(res, sourceUrl = '', targetResolution = null) {
  // Strategi KUALITAS TERTINGGI (permintaan owner): semua kandidat bersih
  // di-probe (unduh + ffprobe + frame) TANPA render pembanding, di-ranking
  // murni (piksel > sisi pendek > WA-aman > fps > bitrate > ukuran;
  // watermark selalu kalah), lalu pemenang disiapkan SEKALI lewat
  // fast-path copy/remux/transcode-audio/transcode. Provider lain
  // (SaveAPI/embed/yt-dlp) diburu untuk yang lebih tinggi, tetapi hanya
  // diunduh bila metadata-nya berpotensi menang atau belum ada hasil
  // >=1080p; budget lunak 150 detik dan hasil terbaik di tangan tidak
  // hilang karena provider lain timeout/gagal. Pilihan kualitas eksplisit
  // user dari menu tetap dihormati: berhenti di sumber pertama yang
  // memenuhi target, provider lain hanya bila target belum terpenuhi.
  const allCandidates = sortTikTokCandidates(
    Array.isArray(res.videoCandidates) && res.videoCandidates.length
      ? res.videoCandidates
      : (res.video ? [{ label: 'video tersedia', url: res.video }] : [])
  )
  const candidates = allCandidates.filter(candidate =>
    !/watermark/i.test(String(candidate?.label || ''))
  )
  const watermarkCandidate = allCandidates.find(candidate =>
    /watermark/i.test(String(candidate?.label || ''))
  )
  if (!candidates.length && !watermarkCandidate?.url && !sourceUrl) {
    throw new Error('Provider tidak menyediakan URL video yang dapat diunduh.')
  }

  const tempDir = await createTikTokTempDir('video')
  const errors = []
  const startedAt = Date.now()
  const huntDeadline = startedAt + PROVIDER_HUNT_BUDGET_MS
  const remainingBudgetMs = () => Math.max(0, huntDeadline - Date.now())
  let bestSource = null
  let ytDlpCleanup = null

  const shortSideOf = source => Math.min(source.sourceInfo.width, source.sourceInfo.height)
  const describeSource = entry => {
    const rank = rankTikTokSource(entry)
    return entry.label + ': ' + rank.width + 'x' + rank.height +
      (rank.fps ? ' ' + Math.round(rank.fps) + 'fps' : '') +
      (rank.bitRate ? ' ' + (rank.bitRate / 1000000).toFixed(2) + 'Mbps' : '') +
      ' mode ' + rank.mode +
      (rank.fileSize ? ' ' + (rank.fileSize / 1024 / 1024).toFixed(1) + 'MB' : '')
  }
  const explainComparison = (winner, loser) => {
    const w = rankTikTokSource(winner)
    const l = rankTikTokSource(loser)
    if (w.watermark !== l.watermark) return 'tanpa watermark mengalahkan watermark'
    if (w.pixels !== l.pixels) return 'piksel lebih besar (' + w.width + 'x' + w.height + ' > ' + l.width + 'x' + l.height + ')'
    if (w.shortSide !== l.shortSide) return 'sisi pendek lebih besar (' + w.shortSide + 'p > ' + l.shortSide + 'p)'
    if (w.waSafe !== l.waSafe) return 'WA-aman (' + w.mode + ') mengalahkan transcode penuh pada resolusi sama'
    if (w.fps !== l.fps) return 'fps lebih tinggi (' + Math.round(w.fps) + ' > ' + Math.round(l.fps) + ')'
    if (w.bitRate !== l.bitRate) return 'bitrate lebih tinggi (' + (w.bitRate / 1000000).toFixed(2) + ' > ' + (l.bitRate / 1000000).toFixed(2) + ' Mbps)'
    if (w.fileSize !== l.fileSize) return 'ukuran file lebih besar pada kualitas setara'
    return 'kualitas setara, sumber yang datang lebih dulu dipertahankan'
  }
  const considerSource = async (source, label) => {
    const entry = { ...source, label }
    if (!bestSource) {
      bestSource = entry
      console.log('[TikTok] Kandidat ' + describeSource(entry) + ' — terbaik sementara (satu-satunya yang terverifikasi).')
      return true
    }
    if (compareTikTokSources(entry, bestSource) > 0) {
      console.log(
        '[TikTok] Kandidat ' + describeSource(entry) +
        ' — MENANG dari ' + bestSource.label + ' karena ' + explainComparison(entry, bestSource) + '.'
      )
      if (bestSource.path && bestSource.path !== entry.path) {
        await fsp.rm(bestSource.path, { force: true }).catch(() => {})
      }
      bestSource = entry
      return true
    }
    console.log(
      '[TikTok] Kandidat ' + describeSource(entry) +
      ' — kalah dari ' + bestSource.label + ' (' + bestSource.sourceInfo.width + 'x' + bestSource.sourceInfo.height +
      ') karena ' + explainComparison(bestSource, entry) + '.'
    )
    if (entry.path && entry.path !== bestSource.path) {
      await fsp.rm(entry.path, { force: true }).catch(() => {})
    }
    return false
  }
  const prepareBest = async () => {
    const outputPath = path.join(tempDir, 'alvareth-tiktok-final.mp4')
    const native = shortSideOf(bestSource)
    // Target di atas resolusi sumber tidak bisa dipenuhi provider mana pun
    // yang tersisa; kirim native tertinggi daripada gagal total.
    const effectiveTarget = targetResolution && targetResolution <= native
      ? targetResolution
      : null
    const prepared = await normalizeVideoToMp4(
      bestSource.path, outputPath, bestSource.sourceInfo, effectiveTarget
    )
    console.log(
      '[TikTok] Kualitas tertinggi terpilih:', describeSource(bestSource),
      '-> kirim', prepared.width + 'x' + prepared.height,
      'mode', prepared.mode,
      'dalam', Math.round((Date.now() - startedAt) / 1000), 'detik'
    )
    return { ...prepared, quality: bestSource.label, sourceInfo: bestSource.sourceInfo }
  }
  const targetMet = () => Boolean(
    targetResolution && bestSource && shortSideOf(bestSource) >= targetResolution
  )
  const huntWorthTrying = () => remainingBudgetMs() > 5000 || !bestSource
  const probeTimeoutMs = capMs => Math.min(
    capMs,
    Math.max(bestSource ? 10000 : 20000, remainingBudgetMs())
  )
  const diskFullError = () => new Error(
    'Penyimpanan server penuh saat mengunduh TikTok (ENOSPC). Percobaan lain dihentikan agar disk tidak makin penuh. ' +
    'Bersihkan file sementara lama atau atur ALVARETH_TIKTOK_TMPDIR ke direktori dengan ruang kosong.'
  )

  try {
    // --- TikWM: probe SEMUA kandidat bersih, paralel terbatas 2. ---
    if (candidates.length) {
      updateCurrentJob({ stage: 'Membandingkan kualitas tertinggi', percent: 35 })
    }
    if (targetResolution) {
      // Menu kualitas eksplisit: perilaku lama, berhenti di sumber
      // pertama yang memenuhi target lalu scale turun sekali.
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]
        try {
          const probed = await probeTikTokSource(candidate.url, tempDir, 'source-' + i, {
            timeoutMs: probeTimeoutMs(60000)
          })
          await considerSource(probed, candidate.label || 'provider')
          if (targetMet()) return await prepareBest()
        } catch (error) {
          errors.push((candidate.label || ('varian #' + (i + 1))) + ': ' + formatTikTokError(error))
          console.warn('[TikTok] Varian gagal:', errors[errors.length - 1])
          if (isDiskFullError(error)) throw diskFullError()
        }
      }
    } else {
      for (let start = 0; start < candidates.length; start += 2) {
        const chunk = candidates.slice(start, start + 2)
        const results = await Promise.allSettled(chunk.map((candidate, offset) =>
          probeTikTokSource(candidate.url, tempDir, 'source-' + (start + offset), {
            timeoutMs: probeTimeoutMs(60000),
            // Persen byte hanya bermakna untuk unduhan tunggal; paralel
            // dipegang tahap "Membandingkan kualitas tertinggi".
            reportProgress: candidates.length === 1
          })
        ))
        for (let offset = 0; offset < results.length; offset++) {
          const candidate = chunk[offset]
          const result = results[offset]
          if (result.status === 'fulfilled') {
            await considerSource(result.value, candidate.label || 'provider')
          } else {
            errors.push((candidate.label || ('varian #' + (start + offset + 1))) + ': ' + formatTikTokError(result.reason))
            console.warn('[TikTok] Varian gagal:', errors[errors.length - 1])
            if (isDiskFullError(result.reason)) throw diskFullError()
          }
        }
      }
    }
    if (targetMet()) return await prepareBest()

    // Konfirmasi tipe media sebelum berburu provider lain bila belum ada
    // video terverifikasi: postingan foto tidak boleh diproses sebagai
    // video. Bila TikWM sudah memberi video, pengecekan ini dilewati.
    if (!bestSource && sourceUrl) {
      const photoPage = await getTikTokPhotoPost(sourceUrl).catch(error => {
        console.warn('[TikTok] Pengecekan metadata foto langsung gagal:', error?.response?.status || error?.message || error)
        return null
      })
      if (photoPage?.isPhotoPost) {
        const photoError = new Error(photoPage.images?.length
          ? 'Postingan foto TikTok terdeteksi; gunakan jalur pengiriman foto.'
          : 'Postingan foto TikTok terdeteksi, tetapi halaman tidak memberikan URL gambar yang dapat diunduh.')
        photoError.photoPost = photoPage
        throw photoError
      }
    }

    const canHuntProviders = Boolean(sourceUrl && /^https?:\/\//i.test(sourceUrl)) &&
      huntWorthTrying() && !targetMet()
    if (canHuntProviders) {
      updateCurrentJob({ stage: 'Membandingkan kualitas tertinggi', percent: 63 })
      const atCeiling = () => Boolean(bestSource && isTikTokQualityCeiling(bestSource))

      // --- SaveAPI: daftar format dulu; probe maks 2 teratas. Di plafon
      // 1080p, hanya unduh bila metadata menunjukkan potensi menang. ---
      if (process.env.SAVEAPI_KEY && huntWorthTrying()) {
        try {
          const saveCandidates = (await getSaveApiTikTokCandidates(sourceUrl)).slice(0, 2)
          if (!saveCandidates.length) {
            errors.push('SaveAPI: tidak ada varian video langsung pada respons.')
          }
          for (let i = 0; i < saveCandidates.length && huntWorthTrying(); i++) {
            const candidate = saveCandidates[i]
            if (atCeiling() && !couldTikTokMetadataBeatSource(bestSource, candidate.metadata)) {
              console.log(
                '[TikTok] ' + candidate.label + ' dilewati: terbaik sudah plafon ' +
                bestSource.sourceInfo.width + 'x' + bestSource.sourceInfo.height +
                ' bitrate sehat dan metadata SaveAPI tidak menunjukkan >1080p/bitrate jauh lebih tinggi.'
              )
              continue
            }
            try {
              const probed = await probeTikTokSource(candidate.url, tempDir, 'saveapi-source-' + i, {
                timeoutMs: probeTimeoutMs(45000),
                reportProgress: false
              })
              await considerSource(probed, candidate.label)
            } catch (error) {
              errors.push(candidate.label + ': ' + formatTikTokError(error))
              console.warn('[TikTok] SaveAPI varian gagal:', errors[errors.length - 1])
              if (isDiskFullError(error)) throw diskFullError()
            }
          }
        } catch (error) {
          if (isDiskFullError(error)) throw error
          errors.push('SaveAPI: ' + formatTikTokError(error))
          console.warn('[TikTok] SaveAPI gagal (hasil terbaik dipertahankan):', error?.message || error)
        }
      }

      // --- Embed resmi: tanpa metadata, jadi di plafon 1080p dilewati;
      // di bawah plafon di-probe dan hanya menang lewat ranking. ---
      if (huntWorthTrying() && !targetMet()) {
        if (atCeiling()) {
          console.log(
            '[TikTok] Embed dilewati: terbaik sudah plafon ' +
            bestSource.sourceInfo.width + 'x' + bestSource.sourceInfo.height +
            ' bitrate sehat; embed tanpa metadata tidak menunjukkan kualitas di atas 1080p.'
          )
        } else {
          try {
            const mediaUrl = await getTikTokEmbedMediaUrl(sourceUrl, res?.videoId)
            const probed = await probeTikTokSource(mediaUrl, tempDir, 'embed-source', {
              timeoutMs: probeTimeoutMs(45000),
              reportProgress: false
            })
            await considerSource(probed, 'TikTok Embed')
          } catch (error) {
            errors.push('embed TikTok: ' + formatTikTokError(error))
            console.warn('[TikTok] Embed gagal (hasil terbaik dipertahankan):', error?.message || error)
            if (isDiskFullError(error)) throw diskFullError()
          }
        }
      }

      // --- yt-dlp: metadata dulu, unduh hanya bila berpotensi menang.
      // Metadata gagal + terbaik <1080p (atau belum ada hasil): unduh
      // langsung sebagai perburuan terakhir sebelum watermark. ---
      if (huntWorthTrying() && !targetMet()) {
        let metadata = null
        let metadataError = null
        try {
          metadata = await getYtDlpMediaMetadata(sourceUrl, {
            timeoutMs: Math.min(30000, Math.max(10000, remainingBudgetMs()))
          })
          console.log(
            '[TikTok] Metadata yt-dlp:', metadata.width + 'x' + metadata.height,
            metadata.fps ? Math.round(metadata.fps) + 'fps' : '',
            metadata.bitRate ? (metadata.bitRate / 1000000).toFixed(2) + 'Mbps' : 'bitrate tidak diketahui',
            metadata.codec || ''
          )
        } catch (error) {
          metadataError = error
          console.warn('[TikTok] Metadata yt-dlp gagal:', error?.message || error)
        }

        let shouldDownload = false
        if (metadata) {
          if (targetResolution) {
            shouldDownload = !bestSource ||
              Math.min(metadata.width, metadata.height) >= targetResolution
            if (!shouldDownload) {
              console.log('[TikTok] yt-dlp dilewati: metadata ' + metadata.width + 'x' + metadata.height +
                ' tidak memenuhi target ' + targetResolution + 'p; hasil terbaik dipertahankan.')
            }
          } else {
            shouldDownload = couldTikTokMetadataBeatSource(bestSource, metadata)
            if (!shouldDownload) {
              console.log('[TikTok] yt-dlp tidak diunduh: metadata tidak mengalahkan terbaik saat ini (' +
                (bestSource
                  ? bestSource.label + ' ' + bestSource.sourceInfo.width + 'x' + bestSource.sourceInfo.height
                  : 'belum ada hasil') + ').')
            }
          }
        } else if (!bestSource || shortSideOf(bestSource) < 1080) {
          shouldDownload = true
          console.log('[TikTok] Metadata yt-dlp tidak bisa didapat dan terbaik ' +
            (bestSource ? shortSideOf(bestSource) + 'p (<1080p)' : 'belum ada') +
            '; mengunduh yt-dlp langsung.')
        } else {
          console.log('[TikTok] yt-dlp dilewati: metadata gagal dan terbaik sudah >=1080p.')
        }

        if (shouldDownload && huntWorthTrying()) {
          let fallback = null
          try {
            fallback = await downloadYoutubeVideoYtDlp(sourceUrl, targetResolution || 'best', (percent, detail) => {
              if (Number.isFinite(Number(percent))) {
                const value = Math.max(0, Math.min(100, Number(percent)))
                terminalProgress('Unduhan yt-dlp', value, 0, NaN, String(detail || '').slice(0, 140))
                setCurrentJobRange(63, 80, 'Mengunduh video (yt-dlp)')
                reportCurrentJobFraction(value / 100, 'Mengunduh video (yt-dlp)')
              } else if (detail) console.log('[TikTok] yt-dlp:', String(detail).slice(0, 200))
            }, {
              outputRoot: tempDir,
              maxFileBytes: MAX_VIDEO_BYTES,
              timeoutMs: Math.max(bestSource ? 15000 : 30000, remainingBudgetMs())
            })
            const fileInfo = await fsp.stat(fallback.path)
            if (!fileInfo.size || fileInfo.size > MAX_VIDEO_BYTES) {
              throw new Error('Unduhan yt-dlp menghasilkan file kosong atau lebih dari 150 MB.')
            }
            updateCurrentJob({ stage: 'Membandingkan kualitas tertinggi', percent: 82 })
            const sourceInfo = await inspectVideoFile(fallback.path, { stage: 'Membandingkan kualitas tertinggi' })
            await verifyFirstVideoFrame(fallback.path)
            ytDlpCleanup = fallback.outputDir
            await considerSource(
              { path: fallback.path, sourceInfo, fileSize: fileInfo.size },
              'yt-dlp ' + sourceInfo.width + 'x' + sourceInfo.height
            )
          } catch (error) {
            errors.push('yt-dlp: ' + formatTikTokError(error))
            console.warn('[TikTok] yt-dlp gagal (hasil terbaik dipertahankan):', error?.message || error)
            if (fallback?.outputDir) ytDlpCleanup = fallback.outputDir
            if (isDiskFullError(error)) throw diskFullError()
          }
        } else if (metadataError && !shouldDownload) {
          errors.push('yt-dlp metadata: ' + formatTikTokError(metadataError))
        }
      }
    }
    if (bestSource) return await prepareBest()

    // Watermark hanya bila semua sumber bersih gagal, berapa pun
    // resolusinya ia tidak pernah mengalahkan sumber bersih.
    if (watermarkCandidate?.url) {
      try {
        console.log('[TikTok] Semua sumber tanpa watermark gagal; mencoba fallback watermark...')
        const probed = await probeTikTokSource(watermarkCandidate.url, tempDir, 'watermark-source')
        await considerSource(probed, watermarkCandidate.label || 'HD watermark fallback')
        return await prepareBest()
      } catch (error) {
        errors.push('watermark fallback: ' + formatTikTokError(error))
        console.warn('[TikTok] Watermark fallback gagal:', error?.message || error)
        if (isDiskFullError(error)) throw diskFullError()
      }
    }

    throw new Error('Semua sumber TikTok gagal. Detail per tahap:\n- ' + errors.join('\n- '))
  } finally {
    if (ytDlpCleanup) await cleanupYtDlpDownload(ytDlpCleanup).catch(() => {})
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

function getTikTokFallbackSourceUrl(res, originalUrl) {
  const source = String(res?.sourceUrl || originalUrl || '').trim()
  const original = String(originalUrl || '').trim()

  // Never rewrite a photo permalink to /video/{id}: TikTok photo posts are
  // collections of images and must not be sent through the video extractor.
  if (/\/photo\/\d+/i.test(source)) return source
  if (/\/photo\/\d+/i.test(original)) return original
  const videoId = String(res?.videoId || '').match(/\d{15,25}/)?.[0] || ''
  const authorId = String(res?.authorId || '').replace(/^@/, '').replace(/[^\w.-]/g, '')

  // Prefer the canonical permalink built from the provider's aweme ID. Keeping
  // vt/vm short URLs here caused embed and yt-dlp to fail when the panel could
  // not follow TikTok's redirect.
  if (/^(https?:\/\/)?(vt|vm)\.tiktok\.com\//i.test(source) ||
      /^(https?:\/\/)?(vt|vm)\.tiktok\.com\//i.test(original)) {
    if (videoId) return 'https://www.tiktok.com/@' + (authorId || 'tiktok') + '/video/' + videoId
    return source || original
  }
  if (res?.isPhotoPost || res?.type === 'image') {
    if (videoId) {
      const authorPath = authorId ? '@' + authorId + '/' : ''
      return 'https://www.tiktok.com/' + authorPath + 'photo/' + videoId
    }
    return source || original
  }
  if (videoId) {
    const authorPath = authorId ? '@' + authorId + '/' : ''
    return 'https://www.tiktok.com/' + authorPath + 'video/' + videoId
  }
  return source || original
}

function safeFilename(value) {
  const name = String(value || 'tiktok-video')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  return (name || 'tiktok-video') + '.mp4'
}

let handler = async (m, { conn, text, usedPrefix, command, progress }) => {
  const prog = progress || m.progress || null
  await reactSafe(conn, m, '✨')

  const isPhotoOnlyCommand = /^ttfoto$/i.test(command)
  const isPhotoToVideoCommand = /^ttfoto2video$/i.test(command)
  const isPhotoAllCommand = /^ttphotoall$/i.test(command)
  const isPhotoSelectCommand = /^ttfotopilih$/i.test(command)
  const isSlideshowCommand = /^ttslideshow$/i.test(command)
  const isSlideshowCustomCommand = /^ttslideshowcustom$/i.test(command)
  const isQualityCommand = /^ttquality$/i.test(command)
  const isPhotoActionCommand = isPhotoOnlyCommand || isPhotoToVideoCommand ||
    isPhotoAllCommand || isPhotoSelectCommand || isSlideshowCommand || isSlideshowCustomCommand

  const input = String(m.autoDownload
    ? (text || '')
    : isPhotoActionCommand || isQualityCommand
      ? (text || m.quoted?.text || m.quoted?.caption || '')
      : (m.quoted ? (m.quoted.text || m.quoted.caption || text || '') : (text || ''))
  ).trim()
  let photoActionKey = null
  if (!input) {
    return m.reply(
      'Contoh:\n' +
      usedPrefix + command + ' https://vt.tiktok.com/xxxx\n' +
      usedPrefix + command + ' anime edit'
    )
  }

  try {
    let url = extractTikTokUrl(input)
    const actionTail = getTikTokActionTail(input)

    if (!url && /^https?:\/\//i.test(input)) {
      throw new Error('Link bukan link TikTok yang dikenali. Kirim tautan TikTok seperti https://www.tiktok.com/... atau https://vt.tiktok.com/...')
    }

    if (!url && (isPhotoOnlyCommand || isPhotoToVideoCommand || isPhotoAllCommand ||
      isPhotoSelectCommand || isSlideshowCommand || isSlideshowCustomCommand || isQualityCommand)) {
      throw new Error('Aksi TikTok ini memerlukan tautan postingan yang sama. Kirim ulang link TikTok lalu pilih menu dari pesan bot.')
    }

    if (!url) {
      prog?.update('Mencari TikTok', 10)
      const results = await tiktokSearch(input)
      if (!results.length) throw new Error('Hasil TikTok tidak ditemukan.')
      url = results[0].url
    }

    if (isPhotoOnlyCommand) {
      const claim = claimPhotoAction(m.chat, m.sender, url)
      if (!claim.acquired) {
        console.info('[TikTok] Mengabaikan pemanggilan .ttfoto duplikat:', {
          chat: m.chat,
          sender: m.sender,
          state: claim.state
        })
        return
      }
      photoActionKey = claim.key
    }

    if (isPhotoOnlyCommand) {
      const cachedPhoto = getCachedSinglePhoto(url)
      if (cachedPhoto) {
        const photoCaption = '📷 *FOTO ASLI TIKTOK*\n\n' +
          '📝 *Judul:* ' + cachedPhoto.title + '\n' +
          '👤 *Kreator:* ' + cachedPhoto.author + '\n\n' +
          '✨ _Downloaded by ' + (global.namebot || 'Alvareth Bot') + '_'
        prog?.update('Mengirim foto', 90)
        await sendMessageWithReconnect(conn, m.chat, {
          image: cachedPhoto.imageBuffer,
          caption: photoCaption
        }, { quoted: m, noAlvarethPreview: true })
        markPhotoActionSent(photoActionKey)
        await reactSafe(conn, m, '✅')
        return
      }
    }

    const needsPhotoPost = isPhotoActionCommand
    let res = needsPhotoPost ? getCachedPhotoPost(url) : null
    if (!res) {
      prog?.update('Mengambil info TikTok', 10)
      res = await tiktokScrape(url)
    }
    if (!res) throw new Error('Gagal mengambil data TikTok. Pastikan tautan masih aktif dan dapat diakses.')
    if (res?.type === 'image' && Array.isArray(res.images) && res.images.length > 0) cachePhotoPost(url, res)
    if (res.isAmbiguousShortLink) {
      throw new Error('Tautan pendek TikTok belum berhasil diarahkan ke postingan aslinya. Bot menghentikan proses agar postingan foto tidak salah diproses sebagai video. Coba kirim tautan lengkap dari TikTok melalui Bagikan > Salin tautan.')
    }

    const title = (res.title || 'TikTok Video').replace(/\s+/g, ' ').trim()
    const uploader = res.author || '-'

    const hasPhotoPost = res.type === 'image' && Array.isArray(res.images) && res.images.length > 0
    if ((res.isPhotoPost || res.type === 'image') && !hasPhotoPost) {
      throw new Error(
        'Postingan foto TikTok terdeteksi, tetapi URL fotonya belum berhasil diambil. ' +
        'Coba kirim tautan lengkap dari TikTok melalui Bagikan > Salin tautan.'
      )
    }
    if (isQualityCommand && hasPhotoPost) {
      throw new Error('Tautan ini merupakan postingan foto TikTok, bukan video. Gunakan menu foto untuk membuat slideshow.')
    }

    if (isPhotoAllCommand) {
      if (!hasPhotoPost) throw new Error('Tautan ini bukan postingan foto/slideshow TikTok.')
      prog?.update('Menyiapkan album foto', 60)
      await sendTikTokPhotoAlbum(conn, m, { images: res.images, title, author: uploader })
      await reactSafe(conn, m, '✅')
      return
    }

    if (isPhotoSelectCommand) {
      if (!hasPhotoPost) throw new Error('Tautan ini bukan postingan foto/slideshow TikTok.')
      await sendPhotoToVideoActionMenus(conn, m, { url, images: res.images, liveVideos: res.liveVideos || [], usedPrefix })
      prog?.waiting('Menunggu pilihan user')
      await reactSafe(conn, m, '✅')
      return
    }

    if (isSlideshowCommand) {
      if (!hasPhotoPost) throw new Error('Tautan ini bukan postingan foto/slideshow TikTok.')
      if (res.images.length === 1) {
        // Satu foto tanpa klip Live Photo tetap dirender: foto diam
        // dijadikan video tanpa efek, hanya gambar + musik (bukan Live Photo).
        await sendTikTokSinglePhotoVideo(conn, m, {
          liveVideoUrl: res.liveVideos?.[0],
          imageUrl: res.images[0],
          audioUrl: res.audio,
          title,
          author: uploader,
          photoIndex: 1,
          photoCount: 1
        })
        await reactSafe(conn, m, '✅')
        return
      }
      if (!actionTail) {
        await sendTikTokSlideshowDurationMenu(conn, m, { url, usedPrefix })
        prog?.waiting('Menunggu pilihan user')
        await reactSafe(conn, m, '✅')
        return
      }
      const seconds = Number(actionTail.split(/\s+/)[0].replace(/s$/i, ''))
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 10) {
        throw new Error('Durasi slide harus 1–10 detik. Pilih dari menu durasi atau gunakan perintah custom.')
      }
      const durations = parseTikTokSlideDurations(Array(res.images.length).fill(seconds), res.images.length)
      const tempDir = await createTikTokTempDir('slideshow-output')
      const outputPath = path.join(tempDir, 'tiktok-slideshow.mp4')
      try {
        prog?.update('Merender slideshow', 65)
        const rendered = await renderTikTokPhotoSlideshow(res.images, res.audio, durations, outputPath)
        const videoCaption = [
          '🎬 *ALVARETH TIKTOK SLIDESHOW*',
          '',
          '✅ *Semua foto berhasil dijadikan satu video*',
          '',
          '🖼️ *Jumlah foto:* ' + rendered.photoCount,
          '⏱️ *Durasi:* ' + Math.round(rendered.duration) + ' detik',
          '⏳ *Durasi per foto:* ' + seconds + ' detik',
          rendered.hasAudio ? '🎵 Musik asli postingan digunakan.' : '🔇 Audio tidak tersedia; video dibuat tanpa suara.',
          '',
          '✨ _Downloaded by Alvareth Bot_ ✨'
        ].join('\n')
        prog?.update('Mengirim hasil', 90)
        await sendMessageWithReconnect(conn, m.chat, {
          video: rendered.buffer,
          mimetype: 'video/mp4',
          fileName: safeFilename(title + '-slideshow'),
          caption: videoCaption
        }, { quoted: m, noAlvarethPreview: true })
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      }
      await reactSafe(conn, m, '✅')
      return
    }

    if (isSlideshowCustomCommand) {
      if (!hasPhotoPost) throw new Error('Tautan ini bukan postingan foto/slideshow TikTok.')
      if (res.images.length === 1) {
        // Durasi custom tetap dihormati untuk foto diam (tanpa efek);
        // untuk Live Photo, durasi mengikuti klip/musik seperti biasa.
        const customDurations = actionTail ? parseTikTokSlideDurations(actionTail, 1) : [0]
        await sendTikTokSinglePhotoVideo(conn, m, {
          liveVideoUrl: res.liveVideos?.[0],
          imageUrl: res.images[0],
          audioUrl: res.audio,
          title,
          author: uploader,
          photoIndex: 1,
          photoCount: 1,
          durationSeconds: customDurations[0] || 0
        })
        await reactSafe(conn, m, '✅')
        return
      }
      if (!actionTail) {
        await sendTikTokSlideshowInstructions(conn, m, { url, imageCount: res.images.length, usedPrefix })
        prog?.waiting('Menunggu pilihan user')
        await reactSafe(conn, m, '✅')
        return
      }
      const durations = parseTikTokSlideDurations(actionTail, res.images.length)
      const tempDir = await createTikTokTempDir('slideshow-custom-output')
      const outputPath = path.join(tempDir, 'tiktok-slideshow-custom.mp4')
      try {
        prog?.update('Merender slideshow', 65)
        const rendered = await renderTikTokPhotoSlideshow(res.images, res.audio, durations, outputPath)
        const videoCaption = [
          '🎬 *ALVARETH TIKTOK SLIDESHOW CUSTOM*',
          '',
          '✅ *Semua foto berhasil dijadikan satu video*',
          '',
          '🖼️ *Jumlah foto:* ' + rendered.photoCount,
          '⏱️ *Durasi total:* ' + Math.round(rendered.duration) + ' detik',
          '⏳ *Durasi per foto:* ' + rendered.durations.join(', ') + ' detik',
          rendered.hasAudio ? '🎵 Musik asli postingan digunakan.' : '🔇 Audio tidak tersedia; video dibuat tanpa suara.',
          '',
          '✨ _Downloaded by Alvareth Bot_ ✨'
        ].join('\n')
        prog?.update('Mengirim hasil', 90)
        await sendMessageWithReconnect(conn, m.chat, {
          video: rendered.buffer,
          mimetype: 'video/mp4',
          fileName: safeFilename(title + '-slideshow-custom'),
          caption: videoCaption
        }, { quoted: m, noAlvarethPreview: true })
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      }
      await reactSafe(conn, m, '✅')
      return
    }

    let targetQuality = null
    if (isQualityCommand) {
      const qualityToken = actionTail.split(/\s+/)[0].replace(/p$/i, '')
      targetQuality = Number(qualityToken)
      if (!Number.isInteger(targetQuality) || targetQuality < 144 || targetQuality > 4320) {
        throw new Error('Kualitas tidak valid. Pilih salah satu resolusi dari menu kualitas video.')
      }
    }

    if (isPhotoToVideoCommand) {
      const photoIndex = Number(actionTail.split(/\s+/)[0] || 0)
      if (!hasPhotoPost) throw new Error('Tautan ini bukan postingan foto/slideshow yang masih tersedia.')
      if (!Number.isInteger(photoIndex) || photoIndex < 1 || photoIndex > res.images.length) {
        throw new Error('Nomor foto tidak valid. Pilih salah satu nomor dari menu foto TikTok.')
      }

      const liveVideoUrl = res.liveVideos?.[photoIndex - 1]
      // Foto diam tidak lagi ditolak: tanpa klip Live Photo, foto
      // dijadikan video tanpa efek + musik asli.
      await sendTikTokSinglePhotoVideo(conn, m, {
        liveVideoUrl,
        imageUrl: res.images[photoIndex - 1],
        audioUrl: res.audio,
        title,
        author: uploader,
        photoIndex,
        photoCount: res.images.length
      })
      await reactSafe(conn, m, '✅')
      return
    }

    if (isPhotoOnlyCommand) {
      if (!hasPhotoPost) {
        throw new Error('Foto asli tidak tersedia dari provider TikTok saat ini. Jalankan .tt lagi untuk membuat tombol foto baru; perintah .ttfoto tidak akan mengirim ulang video.')
      }
      prog?.update('Mengirim foto', 90)
      await sendMessageWithReconnect(conn, m.chat, {
        image: { url: res.images[0] },
        caption: '📷 *FOTO ASLI TIKTOK*\n\n' +
          '📝 *Judul:* ' + title + '\n' +
          '👤 *Kreator:* ' + uploader + '\n\n' +
          '✨ _Downloaded by ' + (global.namebot || 'Alvareth Bot') + '_'
      }, { quoted: m, noAlvarethPreview: true })
      markPhotoActionSent(photoActionKey)
      await reactSafe(conn, m, '✅')
      return
    }

    if (hasPhotoPost) {
      const photoCaption = [
        '📷 *ALVARETH TIKTOK PHOTO PREVIEW*',
        '',
        '✅ *Postingan foto berhasil dideteksi*',
        '',
        '📝 *Judul:* ' + title,
        '👤 *Kreator:* ' + uploader,
        '🖼️ *Jumlah foto:* ' + res.images.length,
        '🎞️ *Klip Live Photo:* ' + (res.liveVideos?.filter(Boolean).length || 0) + ' tersedia',
        '📌 *Pratinjau:* Foto 1 dari ' + res.images.length,
        '',
        '✨ _Downloaded by Alvareth Bot_ ✨'
      ].join('\n')
      await sendMessageWithReconnect(conn, m.chat, {
        image: { url: res.images[0] },
        caption: photoCaption
      }, { quoted: m, noAlvarethPreview: true })
      await sendTikTokCaptionCopyButton(conn, m, title).catch(error =>
        console.warn('[TikTok] Gagal mengirim tombol salin caption:', error?.message || error))
      await sendTikTokPhotoPostMenu(conn, m, { url, images: res.images, liveVideos: res.liveVideos || [], usedPrefix })
      prog?.waiting('Menunggu pilihan user')
      await reactSafe(conn, m, '✅')
      return
    }

    if (res.isPhotoPost) {
      throw new Error('Postingan ini terdeteksi sebagai foto/slideshow TikTok, tetapi URL foto belum berhasil diperoleh. Coba lagi nanti saat TikTok atau provider media tersedia.')
    }

    if (res.video || (Array.isArray(res.videoCandidates) && res.videoCandidates.length) || res.providerFallback === true) {
      const fallbackSourceUrl = getTikTokFallbackSourceUrl(res, url)
      let prepared
      try {
        prog?.update('Mengunduh video', 20)
        prepared = await prepareBestTikTokVideo(res, fallbackSourceUrl, targetQuality)
      } catch (error) {
        const photoPost = error?.photoPost
        if (photoPost?.isPhotoPost && Array.isArray(photoPost.images) && photoPost.images.length) {
          cachePhotoPost(url, photoPost)
          const photoTitle = String(photoPost.title || title).replace(/\s+/g, ' ').trim()
          const photoAuthor = photoPost.author || uploader
          const photoCaption = [
            '📷 *ALVARETH TIKTOK PHOTO PREVIEW*',
            '',
            '✅ *Postingan foto berhasil dideteksi*',
            '',
            '📝 *Judul:* ' + photoTitle,
            '👤 *Kreator:* ' + photoAuthor,
            '🖼️ *Jumlah foto:* ' + photoPost.images.length,
            '📌 *Pratinjau:* Foto 1 dari ' + photoPost.images.length,
            '',
            '✨ _Downloaded by Alvareth Bot_ ✨'
          ].join('\n')
          await sendMessageWithReconnect(conn, m.chat, {
            image: { url: photoPost.images[0] },
            caption: photoCaption
          }, { quoted: m, noAlvarethPreview: true })
          await sendTikTokCaptionCopyButton(conn, m, photoTitle).catch(error =>
            console.warn('[TikTok] Gagal mengirim tombol salin caption:', error?.message || error))
          await sendTikTokPhotoPostMenu(conn, m, { url, images: photoPost.images, liveVideos: photoPost.liveVideos || [], usedPrefix })
          prog?.waiting('Menunggu pilihan user')
          await reactSafe(conn, m, '✅')
          return
        }
        if (photoPost?.isPhotoPost) {
          throw new Error('Postingan ini terdeteksi sebagai foto/slideshow TikTok, tetapi halaman tidak memberikan URL foto yang dapat diunduh. Video fallback dibatalkan agar media foto tidak diproses sebagai video.')
        }
        throw error
      }
      const fileName = safeFilename(title + (isQualityCommand ? '-' + targetQuality + 'p' : ''))
      // Preferensi owner (24 Des 2026): hasil .tt SELALU video biasa,
      // tidak pernah dokumen, berapa pun ukurannya. Aturan lama mengirim
      // dokumen untuk hasil >50MB demi kualitas utuh; owner menolak
      // tampilan dokumen dan menerima risiko WhatsApp menolak/mengompres
      // video yang sangat besar. Jangan kembalikan cabang dokumen ini
      // tanpa persetujuan owner.
      const media = { video: prepared.buffer }
      prog?.update('Mengirim hasil', 90)
      await sendMessageWithReconnect(conn, m.chat, {
        ...media,
        mimetype: 'video/mp4',
        fileName
      }, { quoted: m, noAlvarethPreview: true })

      if (!isQualityCommand && prepared.sourceInfo) {
        await sendTikTokVideoQualityMenu(conn, m, {
          url,
          usedPrefix,
          sourceInfo: prepared.sourceInfo,
          caption: res.caption
        }).catch(error => console.warn('[TikTok] Gagal mengirim menu kualitas:', error?.message || error))
      }
    } else if (!res.audio) {
      throw new Error('Video atau media TikTok tidak ditemukan pada tautan tersebut.')
    }

    if (res.audio && !isQualityCommand) {
      prog?.update('Mengirim audio', 95)
      await sendMessageWithReconnect(conn, m.chat, {
        audio: { url: res.audio },
        mimetype: 'audio/mpeg'
      }, { quoted: m, noAlvarethPreview: true })
    }

    await reactSafe(conn, m, '✅')
  } catch (e) {
    prog?.fail(String(e?.message || e).split('\n')[0])
    releasePhotoAction(photoActionKey)
    await reactSafe(conn, m, '❌')
    console.error('[TikTok Downloader]', e?.stack || e)
    await sendMessageWithReconnect(conn, m.chat, {
      text: 'Gagal memproses TikTok\n\n' + String(e?.message || e) + '\n\nDiagnostik lengkap tersimpan di log server dengan tag [TikTok Downloader]. Kirim pesan error ini beserta log terkait kepada AI untuk analisis.'
    }, { quoted: m }).catch(() => {})
  }
}

handler.help = ['tt', 'tiktok', 'ttfoto', 'ttfoto2video', 'ttphotoall', 'ttfotopilih', 'ttslideshow', 'ttslideshowcustom', 'ttquality']
handler.tags = ['downloader']
handler.command = /^(tt|tiktok|ttfoto|ttfoto2video|ttphotoall|ttfotopilih|ttslideshow|ttslideshowcustom|ttquality)$/i
handler.limit = true
handler.register = false

export default handler
