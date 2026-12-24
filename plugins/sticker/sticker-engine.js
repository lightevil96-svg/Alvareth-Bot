import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import webp from 'node-webpmux'
import { fileTypeFromBuffer } from 'file-type'

const MAX_INPUT_BYTES = 25 * 1024 * 1024
const MAX_FFMPEG_OUTPUT_BYTES = 25 * 1024 * 1024
const MAX_STICKER_BYTES = 500 * 1024
const MAX_STATIC_STICKER_BYTES = 100 * 1024
const ANIMATED_TARGET_BYTES = 480 * 1024
const STATIC_TARGET_BYTES = 96 * 1024
const VIDEO_SECONDS = 10

function isWebp(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
}

function isAnimatedWebp(buffer) {
  if (!isWebp(buffer)) return false
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const type = buffer.subarray(offset, offset + 4).toString('ascii')
    const size = buffer.readUInt32LE(offset + 4)
    if (type === 'ANIM' || type === 'ANMF') return true
    const next = offset + 8 + size + (size & 1)
    if (next <= offset || next > buffer.length) return false
    offset = next
  }
  return false
}

function runFfmpeg(input, outputArgs, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', 'pipe:0',
      ...outputArgs,
      '-f', 'webp', 'pipe:1'
    ]
    let child
    try {
      child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }

    const chunks = []
    let outputBytes = 0
    let stderr = ''
    let settled = false
    let timer

    const finish = (error, result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(result)
    }

    timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(new Error('FFmpeg melewati batas waktu 90 detik.'))
    }, timeoutMs)

    child.stdout.on('data', chunk => {
      outputBytes += chunk.length
      if (outputBytes > MAX_FFMPEG_OUTPUT_BYTES) {
        try { child.kill('SIGKILL') } catch {}
        finish(new Error('Ukuran hasil sementara FFmpeg terlalu besar.'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })

    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-6000)
    })

    child.once('error', error => {
      if (error?.code === 'ENOENT') {
        finish(new Error('FFmpeg tidak ditemukan di server. Pasang FFmpeg pada TokoPanel untuk membuat stiker video.'))
      } else {
        finish(new Error('Tidak dapat menjalankan FFmpeg: ' + (error?.message || error)))
      }
    })

    child.once('close', code => {
      if (settled) return
      if (code !== 0) {
        finish(new Error(
          'FFmpeg gagal (kode ' + code + '): ' +
          (stderr.trim() || 'Tidak ada detail dari FFmpeg.').slice(-1400)
        ))
        return
      }
      const result = Buffer.concat(chunks)
      if (!result.length) {
        finish(new Error('FFmpeg selesai tetapi tidak menghasilkan file WebP.'))
        return
      }
      finish(null, result)
    })

    child.stdin.on('error', error => {
      if (error?.code !== 'EPIPE') {
        stderr = (stderr + '\nInput FFmpeg: ' + (error?.message || error)).slice(-6000)
      }
    })
    child.stdin.end(input)
  })
}

// Opsi fit/background/quality/categories/id ditambahkan saat migrasi dari
// paket formatter stiker lama (2026-12-24): paket itu membawa sharp bersarang
// 0.30.7 yang hidup berdampingan dengan sharp 0.33.5 bot dan diduga kuat
// menyebabkan crash native SIGABRT (mis. .neko setelah .sa). Engine lokal
// ini kini satu-satunya jalur stiker: 'contain' = StickerTypes.FULL lama
// (gambar utuh + padding), 'cover' = StickerTypes.DEFAULT lama (crop
// tengah memenuhi kanvas persegi).
function normalizeFit(value) {
  const fit = String(value || '').toLowerCase()
  if (fit === 'cover' || fit === 'crop' || fit === 'cropped' || fit === 'default') return 'cover'
  return 'contain'
}

function parseBackground(value) {
  if (value == null || value === '' || value === 'transparent') {
    return { r: 0, g: 0, b: 0, alpha: 0 }
  }
  if (typeof value === 'object') {
    const channel = v => Math.max(0, Math.min(255, Math.round(Number(v) || 0)))
    return {
      r: channel(value.r), g: channel(value.g), b: channel(value.b),
      alpha: value.alpha == null ? 1 : Math.max(0, Math.min(1, Number(value.alpha) || 0))
    }
  }
  const named = { white: '#ffffff', black: '#000000' }[String(value).toLowerCase()]
  const hex = String(named || value).trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    const [r, g, b] = hex.split('').map(c => parseInt(c + c, 16))
    return { r, g, b, alpha: 1 }
  }
  if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      alpha: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
    }
  }
  return { r: 0, g: 0, b: 0, alpha: 0 }
}

function ffmpegColor({ r, g, b, alpha }) {
  const byte = v => Math.round(v).toString(16).padStart(2, '0')
  return '0x' + byte(r) + byte(g) + byte(b) + byte(alpha * 255)
}

function qualityLadder(ladder, quality) {
  if (!Number.isFinite(quality)) return ladder
  const capped = ladder.filter(q => q <= quality)
  return capped.length ? capped : [Math.max(1, Math.round(quality))]
}

function stickerFilter(size, fit = 'contain', background = null) {
  if (normalizeFit(fit) === 'cover') {
    return 'scale=' + size + ':' + size + ':force_original_aspect_ratio=increase:flags=lanczos,' +
      'crop=' + size + ':' + size + ',' +
      'format=yuva420p'
  }
  return 'scale=' + size + ':' + size + ':force_original_aspect_ratio=decrease:flags=lanczos,' +
    'pad=' + size + ':' + size + ':(ow-iw)/2:(oh-ih)/2:color=' + ffmpegColor(parseBackground(background)) + ',' +
    'format=yuva420p'
}


async function encodeStillWithFfmpeg(input, { size = 512, fit = 'contain', background = null, quality = null } = {}) {
  let smallest = null
  let lastError = null

  for (const qualityStep of qualityLadder([75, 60, 45, 32, 24, 18, 12], quality)) {
    try {
      const output = await runFfmpeg(input, [
        '-map', '0:v:0',
        '-frames:v', '1',
        '-vf', stickerFilter(size, fit, background),
        '-an', '-sn', '-dn',
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-quality', String(qualityStep),
        '-preset', 'picture',
        '-threads', '1'
      ])
      if (!isWebp(output)) throw new Error('Output FFmpeg bukan file WebP yang valid.')
      if (!smallest || output.length < smallest.length) smallest = output
      if (output.length <= STATIC_TARGET_BYTES) return output
    } catch (error) {
      lastError = error
      if (/FFmpeg tidak ditemukan|Tidak dapat menjalankan FFmpeg|Unknown encoder/i.test(error.message)) break
    }
  }

  if (smallest && smallest.length <= STATIC_TARGET_BYTES) return smallest
  if (smallest) {
    throw new Error(
      'Gambar masih ' + Math.ceil(smallest.length / 1024) +
      ' KB setelah kompresi. Batas stiker foto adalah 100 KB; pilih gambar yang lebih sederhana.'
    )
  }
  if (lastError) throw lastError
  throw new Error('Gambar terlalu besar untuk dikompres menjadi stiker WhatsApp.')
}

async function encodeAnimatedWithFfmpeg(input, { maxSeconds = VIDEO_SECONDS, maxBytes = ANIMATED_TARGET_BYTES, targetBytes = ANIMATED_TARGET_BYTES, size = 512, maxFps = 10, fixedFps = false, fit = 'contain', background = null, quality = null } = {}) {
  let smallest = null
  let lastError = null
  let encoder = 'libwebp_anim'

  // Tangga profil: fps tinggi dulu, kualitas turun bertahap. Saat maxFps
  // masih 10, tangganya persis seperti semula supaya output default tidak
  // berubah; di atas 10 (eksperimen .sa 720p/30fps) ditambah langkah 30/24/
  // 20/15/12 supaya penurunan fps bertahap, bukan langsung jatuh ke 10.
  // Mode fixedFps (.sa saat ini): fps MUTLAK — tidak naik, tidak turun.
  // Tangga profil hanya menurunkan kualitas pada fps tetap = maxFps,
  // sampai kualitas 1, supaya stiker tidak pernah melebihi maxBytes
  // (500 KB untuk .sa).
  const profiles = fixedFps
    ? [55, 45, 35, 28, 22, 18, 12, 8, 5, 3, 1].map(quality => ({ fps: maxFps, quality }))
    : maxFps > 10
    ? [
        { fps: 30, quality: 55 },
        { fps: 24, quality: 55 },
        { fps: 20, quality: 52 },
        { fps: 15, quality: 50 },
        { fps: 12, quality: 48 },
        { fps: 10, quality: 55 },
        { fps: 8, quality: 45 },
        { fps: 6, quality: 35 },
        { fps: 5, quality: 28 },
        { fps: 4, quality: 22 }
      ].filter(profile => profile.fps <= maxFps)
    : [
        { fps: 10, quality: 55 },
        { fps: 8, quality: 45 },
        { fps: 6, quality: 35 },
        { fps: 5, quality: 28 },
        { fps: 4, quality: 22 }
      ]

  // Hasil per kualitas dari percobaan terakhir — dipakai untuk
  // memperkirakan ukuran kanvas berikutnya bila harus mengecil.
  const bytesByQuality = new Map()

  // Satu kali jalan tangga kualitas pada satu ukuran kanvas. Mengembalikan
  // output pertama yang muat targetBytes, atau null (yang terkecil tetap
  // disimpan di `smallest` untuk keputusan fallback pemanggil).
  const trySize = async (trySizeValue, tryProfiles) => {
    for (const profile of tryProfiles) {
      const filter =
        'fps=' + profile.fps + ',' + stickerFilter(trySizeValue, fit, background)
      try {
        let output
        try {
          output = await runFfmpeg(input, [
            '-map', '0:v:0',
            '-t', String(maxSeconds),
            '-vf', filter,
            '-an', '-sn', '-dn',
            '-c:v', encoder,
            '-lossless', '0',
            '-quality', String(profile.quality),
            '-preset', 'picture',
            '-loop', '0',
            '-threads', '1'
          ])
        } catch (error) {
          // Some FFmpeg builds expose libwebp but not the animation alias.
          if (encoder === 'libwebp_anim' && /Unknown encoder|Encoder .* not found/i.test(error.message)) {
            encoder = 'libwebp'
            output = await runFfmpeg(input, [
              '-map', '0:v:0',
              '-t', String(maxSeconds),
              '-vf', filter,
              '-an', '-sn', '-dn',
              '-c:v', encoder,
              '-lossless', '0',
              '-quality', String(profile.quality),
              '-preset', 'picture',
              '-loop', '0',
              '-threads', '1'
            ])
          } else {
            throw error
          }
        }

        if (!isWebp(output)) throw new Error('Output FFmpeg bukan file WebP yang valid.')
        if (!smallest || output.length < smallest.length) smallest = output
        bytesByQuality.set(profile.quality, output.length)
        // Kompresi dulu menuju targetBytes (480 KB): profil pertama yang
        // muat langsung dipakai. maxBytes hanya batas keras — dipakai
        // kalau profil terkecil pun masih di atas target.
        if (output.length <= targetBytes) return output
      } catch (error) {
        lastError = error
        if (/FFmpeg tidak ditemukan|Tidak dapat menjalankan FFmpeg|Unknown encoder/i.test(error.message)) break
      }
    }
    return null
  }

  const cappedProfiles = Number.isFinite(quality)
    ? profiles.map(profile => ({ ...profile, quality: Math.min(profile.quality, Math.max(1, Math.round(quality))) }))
    : profiles
  const fitted = await trySize(size, cappedProfiles)
  if (fitted) return fitted
  if (smallest && smallest.length <= maxBytes) return smallest

  // Mode fixedFps (.sa): bila kualitas 1 di ukuran penuh pun tidak muat,
  // kanvas mengecil (fps tetap 20) sampai muat — daripada menolak video
  // yang panjang/ramai. Ukuran berikutnya diperkirakan dari hasil kualitas
  // 12 (atau dari yang terkecil bila 12 tidak sempat dicoba): biaya
  // per-frame kira-kira sebanding dengan luas kanvas.
  if (fixedFps) {
    const estimateSize = (fromSize, bytes) => {
      if (!Number.isFinite(bytes) || bytes <= 0) return null
      return Math.floor(fromSize * Math.sqrt(targetBytes / bytes) / 8) * 8
    }
    let nextSize = estimateSize(size, bytesByQuality.get(12) ?? (smallest ? smallest.length * 1.3 : null))
    for (let attempt = 0; attempt < 2 && nextSize !== null && nextSize >= 160 && nextSize < size; attempt++) {
      const fittedSmaller = await trySize(nextSize, [35, 22, 12, 8, 5, 1].map(quality => ({ fps: maxFps, quality })))
      if (fittedSmaller) return fittedSmaller
      if (smallest && smallest.length <= maxBytes) return smallest
      const prevSize = nextSize
      nextSize = estimateSize(prevSize, bytesByQuality.get(12) ?? (smallest ? smallest.length * 1.3 : null))
      if (nextSize === null || nextSize >= prevSize) break
    }
  }

  if (smallest && smallest.length <= maxBytes) return smallest
  if (smallest) {
    const limitText = maxBytes >= 1024 * 1024
      ? (maxBytes / 1024 / 1024) + ' MB'
      : Math.ceil(maxBytes / 1024) + ' KB'
    throw new Error(
      'Hasil stiker video masih ' + Math.ceil(smallest.length / 1024) +
      ' KB setelah kompresi. Batas maksimal stiker adalah ' + limitText + '; potong video atau pilih video yang lebih sederhana.'
    )
  }
  if (lastError) throw lastError
  throw new Error('Video tidak dapat dikonversi menjadi WebP animasi.')
}

async function encodeImageWithSharp(input, { size = 512, fit = 'contain', background = null, quality = null } = {}) {
  const sharpModule = await import('sharp')
  const sharp = sharpModule.default || sharpModule
  const metadata = await sharp(input, {
    animated: true,
    failOn: 'error',
    limitInputPixels: 268402689
  }).metadata()
  const animated = Number(metadata.pages || 1) > 1
  const targetBytes = animated ? ANIMATED_TARGET_BYTES : STATIC_TARGET_BYTES
  let smallest = null

  for (const qualityStep of qualityLadder(animated ? [70, 60, 50, 40, 32, 24] : [82, 72, 62, 52, 42, 32, 24, 18, 12], quality)) {
    const output = await sharp(input, {
      animated: true,
      failOn: 'error',
      limitInputPixels: 268402689
    })
      .rotate()
      .resize(size, size, {
        fit: normalizeFit(fit),
        position: 'centre',
        background: parseBackground(background),
        withoutEnlargement: false
      })
      .webp({
        quality: qualityStep,
        alphaQuality: 80,
        effort: 6,
        smartSubsample: true,
        loop: 0,
        delay: 100
      })
      .toBuffer()

    if (!isWebp(output)) throw new Error('Sharp tidak menghasilkan WebP yang valid.')
    if (!smallest || output.length < smallest.length) smallest = output
    if (output.length <= targetBytes) return output
  }

  if (smallest && smallest.length <= targetBytes) return smallest
  if (animated) return encodeAnimatedWithFfmpeg(input, { size, fit, background, quality })
  return encodeStillWithFfmpeg(input, { size, fit, background, quality })
}

function createExif(packname, author, { categories = null, id = null } = {}) {
  const emojis = Array.isArray(categories)
    ? categories.map(c => String(c).slice(0, 32)).filter(Boolean).slice(0, 8)
    : []
  const metadata = {
    'sticker-pack-id': id ? String(id).slice(0, 128) : randomBytes(16).toString('hex'),
    'sticker-pack-name': String(packname || 'Alvareth Bot').slice(0, 128),
    'sticker-pack-publisher': String(author || '').slice(0, 128),
    emojis: emojis.length ? emojis : ['']
  }
  const json = Buffer.from(JSON.stringify(metadata), 'utf8')
  const header = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ])
  const exif = Buffer.concat([header, json])
  exif.writeUIntLE(json.length, 14, 4)
  return exif
}

async function attachStickerExif(buffer, packname, author, metadataOptions = {}) {
  const image = new webp.Image()
  await image.load(buffer)
  image.exif = createExif(packname, author, metadataOptions)
  const output = await image.save(null)
  const result = Buffer.from(output)
  if (!isWebp(result)) throw new Error('Gagal menambahkan metadata stiker WebP.')
  return result
}

/**
 * Convert one downloaded WhatsApp image/video into a WhatsApp-compatible WebP.
 * Conversion is local: no public upload service or third-party sticker API.
 */
export async function createStickerFromBuffer(input, options = {}) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new TypeError('Data media bukan Buffer.')
  }
  const buffer = Buffer.from(input)
  if (!buffer.length) throw new Error('File media kosong.')
  if (buffer.length > MAX_INPUT_BYTES) {
    throw new Error('Ukuran media ' + Math.ceil(buffer.length / 1024 / 1024) + ' MB melebihi batas 25 MB.')
  }

  const detected = await fileTypeFromBuffer(buffer).catch(() => null)
  const detectedMime = String(detected?.mime || '').toLowerCase()
  const mimeHint = String(options.mimeHint || '').toLowerCase()
  const mediaType = String(options.mediaType || '').toLowerCase()
  const detectedIsImage = detectedMime.startsWith('image/')
  const detectedIsVideo = detectedMime.startsWith('video/') || detectedMime === 'application/mp4'

  // Trust a recognized file signature first, but keep WhatsApp's media node
  // type as a fallback when file-type cannot identify a less common codec.
  const isVideo = detectedIsVideo ||
    (!detectedIsImage && (
      mimeHint.startsWith('video/') ||
      mimeHint === 'video' ||
      /video|ptv/i.test(mediaType)
    ))
  const isImage = detectedIsImage ||
    (!detectedIsVideo && (
      mimeHint.startsWith('image/') ||
      mimeHint === 'image' ||
      /image/i.test(mediaType)
    ))

  if (!isImage && !isVideo) {
    throw new Error('Format media tidak didukung. Gunakan JPG, PNG, WEBP, GIF, atau video MP4.')
  }

  let webpBuffer
  const requestedBytes = Number(options.maxStickerBytes)
  const maxStickerBytes = Number.isFinite(requestedBytes) && requestedBytes > 0
    ? requestedBytes
    : MAX_STICKER_BYTES
  const requestedTargetBytes = Number(options.targetBytes)
  const targetBytes = Number.isFinite(requestedTargetBytes) && requestedTargetBytes > 0
    ? requestedTargetBytes
    : ANIMATED_TARGET_BYTES
  const requestedSize = Number(options.size)
  const size = Number.isFinite(requestedSize) && requestedSize > 0
    ? Math.round(requestedSize)
    : 512
  const requestedFps = Number(options.maxFps)
  const maxFps = Number.isFinite(requestedFps) && requestedFps > 0
    ? requestedFps
    : 10
  const fixedFps = options.fixedFps === true
  const fit = normalizeFit(options.fit || options.type)
  const background = options.background ?? null
  const requestedQuality = Number(options.quality)
  const quality = Number.isFinite(requestedQuality) && requestedQuality > 0
    ? Math.max(1, Math.min(100, Math.round(requestedQuality)))
    : null
  if (isVideo || detected?.ext === 'gif' || detected?.ext === 'apng') {
    const requestedSeconds = Number(options.maxVideoSeconds)
    const maxVideoSeconds = Number.isFinite(requestedSeconds) && requestedSeconds > 0
      ? requestedSeconds
      : VIDEO_SECONDS
    webpBuffer = await encodeAnimatedWithFfmpeg(buffer, { maxSeconds: maxVideoSeconds, maxBytes: maxStickerBytes, targetBytes, size, maxFps, fixedFps, fit, background, quality })
  } else {
    try {
      webpBuffer = await encodeImageWithSharp(buffer, { size, fit, background, quality })
    } catch (error) {
      console.warn('[STICKER] Sharp gagal; mencoba konversi gambar lokal dengan FFmpeg:', error?.message || error)
      webpBuffer = await encodeStillWithFfmpeg(buffer, { size, fit, background, quality })
    }
  }

  if (!isWebp(webpBuffer)) {
    throw new Error('Hasil konversi tidak memiliki struktur file WebP yang valid.')
  }

  const finalBuffer = await attachStickerExif(webpBuffer, options.packname, options.author, { categories: options.categories, id: options.id })
  const isAnimatedOutput = isAnimatedWebp(webpBuffer)
  const finalLimit = isAnimatedOutput ? maxStickerBytes : MAX_STATIC_STICKER_BYTES
  if (finalBuffer.length > finalLimit) {
    const finalLimitText = finalLimit >= 1024 * 1024
      ? (finalLimit / 1024 / 1024) + ' MB'
      : Math.ceil(finalLimit / 1024) + ' KB'
    throw new Error(isAnimatedOutput
      ? 'File stiker animasi akhir melebihi batas ' + finalLimitText + ' setelah metadata ditambahkan.'
      : 'File stiker foto akhir melebihi batas 100 KB setelah metadata ditambahkan.')
  }

  return finalBuffer
}

export const stickerLimits = Object.freeze({
  maxInputBytes: MAX_INPUT_BYTES,
  maxStickerBytes: MAX_STICKER_BYTES,
  maxStaticStickerBytes: MAX_STATIC_STICKER_BYTES,
  maxVideoSeconds: VIDEO_SECONDS
})
