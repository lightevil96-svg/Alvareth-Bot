import { generateWAMessageFromContent, proto } from 'baileys'
import { tiktokSearch, tiktokScrape, getTikTokPhotoPost } from '../../lib/scrape/tikwm.js'
import { downloadYoutubeVideoYtDlp, cleanupDownload as cleanupYtDlpDownload } from '../../lib/scrape/youtube.js'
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
  compareTikTokResolution,
  getTikTokScaleFilter,
  parseTikTokSlideDurations,
  buildTikTokCaptionCopy,
  buildTikTokCaptionCopyButton,
  buildTikTokVideoMenuButtons
} from '../../lib/tiktok-workflow.js'

const MAX_VIDEO_BYTES = 150 * 1024 * 1024
const MAX_INLINE_VIDEO_BYTES = 50 * 1024 * 1024
const MAX_TIKTOK_PHOTOS = 40
const MAX_TIKTOK_PHOTO_BYTES = 120 * 1024 * 1024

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

function runFfmpeg(args, { durationSeconds = 0, label = 'Konversi MP4' } = {}) {
  setCurrentJobRange(65, 85, label)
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

async function inspectVideoFile(filePath) {
  let output = ''
  let errorOutput = ''
  await new Promise((resolve, reject) => {
    const child = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height',
      '-of', 'json', filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('ffprobe timeout saat memeriksa file TikTok.'))
    }, 20000)
    child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-20000) })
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
  return {
    duration,
    width: Number(video.width),
    height: Number(video.height),
    codec: video.codec_name,
    audioCodec: audio?.codec_name || null,
    formatName: String(data.format?.format_name || '')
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

async function downloadVideoFile(url, destination) {
  setCurrentJobRange(20, 60, 'Mengunduh video')
  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: 120000,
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
        terminalProgress('Unduh video', percent, elapsed, eta, detail)
        if (contentLength > 0) reportCurrentJobFraction(bytes / contentLength, 'Mengunduh video')
        else updateCurrentJob({ stage: 'Mengunduh video' })
      }
      callback(null, chunk)
    }
  })

  await pipeline(response.data, limiter, fs.createWriteStream(destination))
  reportCurrentJobFraction(1, 'Mengunduh video')
  const downloadElapsed = (Date.now() - startedAt) / 1000
  process.stdout.write('\r[TikTok] Unduh video | 100.0% | selesai dalam ' + formatDuration(downloadElapsed) + '                    \n')
  const info = await fsp.stat(destination)
  if (info.size < 4096) throw new Error('File video terlalu kecil atau tidak lengkap.')
  if (info.size > MAX_VIDEO_BYTES) throw new Error('File video melebihi batas aman 150 MB.')
  const detected = await fileTypeFromFile(destination)
  if (!detected?.mime?.startsWith('video/')) {
    throw new Error('Data CDN TikTok bukan kontainer video yang dikenali (signature ' + String(detected?.mime || 'tidak terdeteksi') + '). URL media bisa kedaluwarsa atau provider mengirim data rusak.')
  }
  return info.size
}

// Always re-render TikTok sources with FFmpeg. This normalizes the container/codecs
// and makes the selected output resolution deterministic without upscaling.
async function normalizeVideoToMp4(input, output, knownInfo = null, targetResolution = null) {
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

  const durationSeconds = sourceInfo.duration || await getMediaDuration(input)
  const scaleFilter = getTikTokScaleFilter(sourceInfo.width, sourceInfo.height, requestedResolution)
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-vf', scaleFilter,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-threads:v', '2',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    '-sn', '-dn',
    output
  ], { durationSeconds, label: 'Render ulang MP4 ' + requestedResolution + 'p' })

  const info = await fsp.stat(output)
  if (info.size < 4096) throw new Error('Hasil render ulang MP4 tidak lengkap.')
  if (info.size > MAX_VIDEO_BYTES) throw new Error('Hasil video melebihi batas pengiriman 150 MB.')

  const buffer = await fsp.readFile(output)
  if (!buffer.subarray(0, 32).includes(Buffer.from('ftyp'))) {
    throw new Error('Struktur kontainer hasil render bukan MP4.')
  }
  const outputInfo = await inspectVideoFile(output)
  await verifyFirstVideoFrame(output)
  return {
    buffer,
    size: info.size,
    mode: 'transcode',
    width: outputInfo.width,
    height: outputInfo.height,
    duration: outputInfo.duration,
    qualityResolution: requestedResolution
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

    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-stream_loop', '-1', '-i', liveVideoPath
    ]
    if (hasAudio) args.push('-i', audioPath)
    args.push(
      '-t', String(duration),
      '-map', '0:v:0',
      ...(hasAudio ? ['-map', '1:a:0'] : []),
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-threads:v', '2',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-shortest'] : ['-an']),
      '-movflags', '+faststart',
      outputPath
    )
    await runFfmpeg(args, { durationSeconds: duration, label: 'Render Live Photo + musik' })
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
    for (let index = 0; index < images.length; index++) {
      const imageUrl = images[index]
      if (!/^https?:\/\//i.test(String(imageUrl || ''))) throw new Error('URL foto ke-' + (index + 1) + ' tidak valid.')
      const imageBuffer = await downloadToBuffer(imageUrl, 20 * 1024 * 1024)
      totalImageBytes += imageBuffer.length
      if (totalImageBytes > MAX_TIKTOK_PHOTO_BYTES) {
        throw new Error('Total ukuran foto melebihi batas aman 120 MB. Pilih foto lebih sedikit atau gunakan pengambilan foto biasa.')
      }
      const imagePath = path.join(tempDir, 'slide-' + String(index + 1).padStart(2, '0') + '.img')
      await fsp.writeFile(imagePath, imageBuffer)
      const detected = await fileTypeFromFile(imagePath)
      if (!detected?.mime?.startsWith('image/')) {
        throw new Error('File foto ke-' + (index + 1) + ' bukan gambar yang valid.')
      }
      imagePaths.push(imagePath)
    }

    if (audioUrl) {
      try {
        const audioBuffer = await downloadToBuffer(audioUrl, 30 * 1024 * 1024)
        await fsp.writeFile(audioPath, audioBuffer)
        hasAudio = (await getMediaDuration(audioPath)) > 0
        if (!hasAudio) console.warn('[TikTok] Audio slideshow tidak terbaca; render dilanjutkan tanpa musik.')
      } catch (error) {
        console.warn('[TikTok] Audio asli slideshow tidak bisa diambil; render dilanjutkan tanpa musik:', error?.message || error)
        hasAudio = false
      }
    }

    const args = ['-hide_banner', '-loglevel', 'error', '-y']
    for (let index = 0; index < imagePaths.length; index++) {
      args.push('-loop', '1', '-framerate', '30', '-t', String(durations[index]), '-i', imagePaths[index])
    }
    if (hasAudio) args.push('-stream_loop', '-1', '-i', audioPath)

    const filterParts = imagePaths.map((_, index) =>
      '[' + index + ':v]scale=720:1280:force_original_aspect_ratio=decrease,' +
      'pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v' + index + ']'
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
      '-preset', 'veryfast',
      '-threads:v', '2',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-shortest'] : ['-an']),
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
    const imageBuffer = await downloadToBuffer(imageUrl, 20 * 1024 * 1024)
    await fsp.writeFile(imagePath, imageBuffer)
    const detected = await fileTypeFromFile(imagePath)
    if (!detected?.mime?.startsWith('image/')) {
      throw new Error('File foto TikTok bukan gambar yang valid.')
    }

    if (audioUrl) {
      try {
        const audioBuffer = await downloadToBuffer(audioUrl, 30 * 1024 * 1024)
        await fsp.writeFile(audioPath, audioBuffer)
        const audioDuration = await getMediaDuration(audioPath)
        if (audioDuration > 0) {
          hasAudio = true
          duration = Math.min(audioDuration, 60)
        }
      } catch (error) {
        console.warn('[TikTok] Gagal mengambil musik asli foto diam:', error?.message || error)
      }
    }
    if (!duration) {
      const requested = Number(requestedDurationSeconds)
      duration = Number.isFinite(requested) && requested >= 1
        ? Math.min(requested, 60)
        : 5
    }

    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-loop', '1', '-framerate', '30', '-t', String(duration), '-i', imagePath
    ]
    if (hasAudio) args.push('-i', audioPath)
    args.push(
      '-map', '0:v:0',
      ...(hasAudio ? ['-map', '1:a:0'] : []),
      // No zoompan / Ken Burns / pan: the still image is only scaled and
      // padded to 720x1280 and held as-is, so every frame is identical.
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-threads:v', '2',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-shortest'] : ['-an']),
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
    timeout: 20000,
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

async function prepareFromTikTokEmbed(sourceUrl, tempDir, videoId = '', targetResolution = null) {
  const mediaUrl = await getTikTokEmbedMediaUrl(sourceUrl, videoId)
  const sourcePath = path.join(tempDir, 'embed-source.bin')
  const outputPath = path.join(tempDir, 'embed-fallback.mp4')
  await downloadVideoFile(mediaUrl, sourcePath)
  const sourceInfo = await inspectVideoFile(sourcePath)
  await verifyFirstVideoFrame(sourcePath)
  console.log('[TikTok] Sumber embed terverifikasi:', sourceInfo.codec, sourceInfo.width + 'x' + sourceInfo.height, formatDuration(sourceInfo.duration))
  const normalized = await normalizeVideoToMp4(sourcePath, outputPath, sourceInfo, targetResolution)
  return { ...normalized, sourceInfo }
}

async function getSaveApiTikTokCandidates(sourceUrl) {
  const apiKey = String(process.env.SAVEAPI_KEY || '').trim()
  if (!apiKey || !sourceUrl) return []

  const response = await axios.get('https://api.saveapi.org/v1/download', {
    params: { url: sourceUrl },
    timeout: 25000,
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
  }).map((item, index) => ({
    label: 'SaveAPI ' + String(item.label || item.quality || item.format || ('varian ' + (index + 1))),
    url: item.url
  }))
}

async function prepareBestTikTokVideo(res, sourceUrl = '', targetResolution = null) {
  // A provider label such as "HD" is not proof that its file is the best
  // rendition. Download and inspect every available non-watermarked source,
  // then keep the highest verified output instead of returning the first one.
  const allCandidates = Array.isArray(res.videoCandidates) && res.videoCandidates.length
    ? res.videoCandidates
    : (res.video ? [{ label: 'video tersedia', url: res.video }] : [])
  const candidates = allCandidates.filter(candidate =>
    !/watermark/i.test(String(candidate?.label || ''))
  )
  const watermarkCandidate = allCandidates.find(candidate =>
    /watermark/i.test(String(candidate?.label || ''))
  )
  if (!candidates.length && !watermarkCandidate?.url && !sourceUrl) throw new Error('Provider tidak menyediakan URL video yang dapat diunduh.')

  const tempDir = await createTikTokTempDir('video')
  const errors = []
  let bestPrepared = null

  const considerPrepared = (prepared, label) => {
    if (!bestPrepared || compareTikTokResolution(prepared, bestPrepared) > 0) {
      bestPrepared = prepared
      console.log(
        '[TikTok] Sumber kualitas terbaik sementara:',
        label,
        prepared.width + 'x' + prepared.height
      )
      return true
    }
    console.log(
      '[TikTok] Varian ' + label + ' (' + prepared.width + 'x' + prepared.height +
      ') tidak lebih tinggi daripada sumber terbaik ' +
      bestPrepared.width + 'x' + bestPrepared.height + '.'
    )
    return false
  }

  try {
    // Inspect every TikWM rendition. "HD" and "Standard" are provider labels;
    // the actual ffprobe dimensions decide which one wins.
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      if (!candidate?.url || !/^https?:\/\//i.test(candidate.url)) continue
      const sourcePath = path.join(tempDir, 'source-' + i + '.bin')
      const outputPath = path.join(tempDir, 'alvareth-tiktok-' + i + '.mp4')

      try {
        const freeBytes = await availableDiskBytes(tempDir)
        if (freeBytes < 32 * 1024 * 1024) {
          throw new Error('Ruang disk sementara tersisa kurang dari 32 MB. Kosongkan disk TokoPanel atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi yang memiliki ruang lebih besar.')
        }
        console.log('\n[TikTok] Memeriksa varian ' + (candidate.label || ('#' + (i + 1))) + '...')
        await downloadVideoFile(candidate.url, sourcePath)
        const sourceInfo = await inspectVideoFile(sourcePath)
        console.log('[TikTok] Sumber terverifikasi:', sourceInfo.codec, sourceInfo.width + 'x' + sourceInfo.height, formatDuration(sourceInfo.duration))
        await verifyFirstVideoFrame(sourcePath)
        const normalized = await normalizeVideoToMp4(sourcePath, outputPath, sourceInfo, targetResolution)
        considerPrepared({
          ...normalized,
          quality: candidate.label || 'provider',
          sourceInfo
        }, candidate.label || ('provider #' + (i + 1)))
      } catch (error) {
        const detail = (error?.message || String(error)).slice(0, 500)
        errors.push((candidate.label || ('varian #' + (i + 1))) + ': ' + formatTikTokError(error))
        console.warn('[TikTok] Varian gagal; file parsial dibuang:', errors[errors.length - 1], '| detail:', detail)
        if (isDiskFullError(error)) {
          throw new Error('Penyimpanan server penuh saat mengunduh/merender TikTok (ENOSPC). Percobaan lain dihentikan agar disk tidak makin penuh. Bersihkan file sementara lama atau atur ALVARETH_TIKTOK_TMPDIR ke direktori dengan ruang kosong.')
        }
      } finally {
        await Promise.all([
          fsp.rm(sourcePath, { force: true }).catch(() => {}),
          fsp.rm(outputPath, { force: true }).catch(() => {})
        ])
      }
    }

    // If configured, compare SaveAPI renditions even when TikWM succeeded.
    // A successful low-resolution provider response must not hide a better file.
    if (process.env.SAVEAPI_KEY && sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
      try {
        console.log('[TikTok] Membandingkan resolusi dari resolver SaveAPI...')
        const saveCandidates = await getSaveApiTikTokCandidates(sourceUrl)
        for (let i = 0; i < saveCandidates.length; i++) {
          const candidate = saveCandidates[i]
          const sourcePath = path.join(tempDir, 'saveapi-source-' + i + '.bin')
          const outputPath = path.join(tempDir, 'saveapi-fallback-' + i + '.mp4')
          try {
            await downloadVideoFile(candidate.url, sourcePath)
            const sourceInfo = await inspectVideoFile(sourcePath)
            await verifyFirstVideoFrame(sourcePath)
            const normalized = await normalizeVideoToMp4(sourcePath, outputPath, sourceInfo, targetResolution)
            considerPrepared({
              ...normalized,
              quality: 'SaveAPI ' + sourceInfo.width + 'x' + sourceInfo.height,
              sourceInfo
            }, 'SaveAPI ' + sourceInfo.width + 'x' + sourceInfo.height)
          } catch (error) {
            errors.push(candidate.label + ': ' + formatTikTokError(error))
            if (isDiskFullError(error)) throw error
          } finally {
            await Promise.all([
              fsp.rm(sourcePath, { force: true }).catch(() => {}),
              fsp.rm(outputPath, { force: true }).catch(() => {})
            ])
          }
        }
        if (!saveCandidates.length) errors.push('SaveAPI: tidak ada varian video langsung pada respons.')
      } catch (error) {
        errors.push('SaveAPI: ' + formatTikTokError(error))
        console.warn('[TikTok] SaveAPI comparison failed:', error?.stack || error)
        if (isDiskFullError(error)) {
          throw new Error('Disk server penuh saat pemeriksaan SaveAPI TikTok. Bersihkan penyimpanan atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi lain.')
        }
      }
    }

    // Confirm the media type before asking other extractors for another rendition.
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

    // Compare the official TikTok embed rendition even when a provider file
    // already works; it can expose a higher-quality signed CDN stream.
    if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
      try {
        console.log('[TikTok] Membandingkan kualitas dari TikTok Embed resmi...')
        const normalized = await prepareFromTikTokEmbed(sourceUrl, tempDir, res?.videoId, targetResolution)
        considerPrepared({
          ...normalized,
          quality: 'TikTok embed fallback'
        }, 'TikTok Embed')
      } catch (error) {
        errors.push('embed TikTok: ' + formatTikTokError(error))
        console.warn('[TikTok] Embed comparison failed:', error?.stack || error)
        if (isDiskFullError(error)) {
          throw new Error('Disk server penuh saat pemeriksaan embed TikTok. Bersihkan penyimpanan atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi lain.')
        }
      } finally {
        await Promise.all([
          fsp.rm(path.join(tempDir, 'embed-source.bin'), { force: true }).catch(() => {}),
          fsp.rm(path.join(tempDir, 'embed-fallback.mp4'), { force: true }).catch(() => {})
        ])
      }

      let fallback = null
      try {
        console.log('[TikTok] Memeriksa resolusi tertinggi melalui yt-dlp (tanpa batas resolusi)...')
        fallback = await downloadYoutubeVideoYtDlp(sourceUrl, targetResolution || 'best', (percent, detail) => {
          if (Number.isFinite(Number(percent))) {
            const value = Math.max(0, Math.min(100, Number(percent)))
            terminalProgress('Pemeriksaan yt-dlp', value, 0, NaN, String(detail || '').slice(0, 140))
          } else if (detail) console.log('[TikTok] yt-dlp:', String(detail).slice(0, 200))
        }, { outputRoot: tempDir })
        const fileInfo = await fsp.stat(fallback.path)
        if (!fileInfo.size || fileInfo.size > MAX_VIDEO_BYTES) {
          throw new Error('Fallback yt-dlp menghasilkan file kosong atau lebih dari 150 MB.')
        }
        const sourceInfo = await inspectVideoFile(fallback.path)
        await verifyFirstVideoFrame(fallback.path)
        const normalizedPath = path.join(tempDir, 'yt-dlp-fallback.mp4')
        const normalized = await normalizeVideoToMp4(fallback.path, normalizedPath, sourceInfo, targetResolution)
        considerPrepared({
          ...normalized,
          quality: 'yt-dlp ' + sourceInfo.width + 'x' + sourceInfo.height,
          sourceInfo
        }, 'yt-dlp ' + sourceInfo.width + 'x' + sourceInfo.height)
      } catch (error) {
        errors.push('yt-dlp: ' + formatTikTokError(error))
        console.warn('[TikTok] Pemeriksaan yt-dlp gagal:', error?.stack || error)
        if (isDiskFullError(error)) {
          throw new Error('Disk server penuh saat pemeriksaan yt-dlp TikTok. Bersihkan penyimpanan atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi lain yang memiliki ruang cukup.')
        }
      } finally {
        if (fallback?.outputDir) await cleanupYtDlpDownload(fallback.outputDir).catch(() => {})
      }
    }

    // Only use a watermarked rendition if every clean source failed.
    if (!bestPrepared && watermarkCandidate?.url && /^https?:\/\//i.test(watermarkCandidate.url)) {
      const sourcePath = path.join(tempDir, 'watermark-source.bin')
      const outputPath = path.join(tempDir, 'watermark-fallback.mp4')
      try {
        console.log('[TikTok] Semua sumber tanpa watermark gagal; memeriksa fallback watermark...')
        await downloadVideoFile(watermarkCandidate.url, sourcePath)
        const sourceInfo = await inspectVideoFile(sourcePath)
        await verifyFirstVideoFrame(sourcePath)
        const normalized = await normalizeVideoToMp4(sourcePath, outputPath, sourceInfo, targetResolution)
        bestPrepared = {
          ...normalized,
          quality: 'HD watermark fallback',
          sourceInfo
        }
        console.log('[TikTok] Fallback watermark berhasil diverifikasi:', sourceInfo.width + 'x' + sourceInfo.height)
      } catch (error) {
        errors.push('watermark fallback: ' + formatTikTokError(error))
        console.warn('[TikTok] Watermark fallback dilewati:', error?.message || error)
        if (isDiskFullError(error)) {
          throw new Error('Disk server penuh saat fallback watermark TikTok. Bersihkan penyimpanan atau atur ALVARETH_TIKTOK_TMPDIR ke lokasi lain.')
        }
      } finally {
        await Promise.all([
          fsp.rm(sourcePath, { force: true }).catch(() => {}),
          fsp.rm(outputPath, { force: true }).catch(() => {})
        ])
      }
    }

    if (bestPrepared) {
      console.log(
        '[TikTok] Mengirim resolusi tertinggi yang berhasil diverifikasi:',
        bestPrepared.width + 'x' + bestPrepared.height,
        '(' + bestPrepared.quality + ')'
      )
      return bestPrepared
    }
    throw new Error('Semua sumber TikTok gagal. Detail per tahap:\n- ' + errors.join('\n- '))
  } finally {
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
        prog?.update('Mengunduh dan merender video', 20)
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
      const media = prepared.size > MAX_INLINE_VIDEO_BYTES
        ? { document: prepared.buffer }
        : { video: prepared.buffer }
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
