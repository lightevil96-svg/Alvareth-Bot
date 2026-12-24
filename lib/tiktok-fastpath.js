// Keputusan fast-path output TikTok: apakah file sumber bisa dikirim apa
// adanya (copy), cukup di-remux -c copy + faststart, cukup audio yang
// di-encode ulang, atau memang harus transcode video penuh.
//
// Latar: jalur lama SELALU re-encode libx264 untuk semua sumber, termasuk
// MP4 h264/yuv420p/AAC yang sudah aman untuk WhatsApp. Di Chromebook itu
// 9 detik untuk 576p dan 80+ detik untuk 1080p, padahal file sumbernya
// sudah .mp4 yang valid. Fungsi di sini murni (tanpa I/O) agar kriterianya
// bisa dites tanpa ffmpeg/jaringan; plugin yang mengeksekusi keputusannya.

export const WA_SAFE_MAX_LONG_SIDE = 1920
export const WA_SAFE_MAX_FPS = 60

export function parseFrameRate(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0
  const text = String(value || '').trim()
  if (!text) return 0
  const fraction = text.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/)
  if (fraction) {
    const denominator = Number(fraction[2])
    return denominator > 0 ? Number(fraction[1]) / denominator : 0
  }
  const parsed = Number(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function isMp4Container(formatName) {
  const formats = String(formatName || '').toLowerCase().split(',').map(v => v.trim())
  // ffprobe melaporkan MP4/MOV/M4A sebagai "mov,mp4,m4a,3gp,3g2,mj2".
  return formats.includes('mp4') || formats.includes('mov')
}

function audioNeedsReencode(info) {
  const codec = String(info?.audioCodec || '').toLowerCase()
  if (!codec) return { needed: false, reason: 'tanpa audio' }
  const channels = Number(info?.audioChannels) || 0
  const layout = String(info?.audioChannelLayout || '').toLowerCase()
  const sampleRate = Number(info?.audioSampleRate) || 0
  if (codec !== 'aac') {
    return { needed: true, reason: 'audio ' + codec + ' bukan AAC' }
  }
  // Layout surround aneh (mis. "2 channels (SL+SR)") membuat encoder AAC
  // FFmpeg abort; layout seperti itu tidak aman walau codec-nya AAC.
  if (layout && !/^(mono|stereo|1\.0|2\.0)$/.test(layout)) {
    return { needed: true, reason: 'layout audio "' + layout + '" tidak standar' }
  }
  if (channels > 2) return { needed: true, reason: 'audio ' + channels + ' kanal' }
  if (sampleRate > 48000) return { needed: true, reason: 'sample rate audio ' + sampleRate + ' Hz' }
  return { needed: false, reason: 'audio AAC aman' }
}

/**
 * Tentukan cara menyiapkan MP4 WhatsApp-aman dari info ffprobe sumber.
 *
 * @param {object} info hasil inspectVideoFile (codec, pixFmt, width, height,
 *   fps, rotation, formatName, faststart, audioCodec, audioChannels,
 *   audioChannelLayout, audioSampleRate)
 * @param {number|null} targetResolution sisi pendek yang diminta user lewat
 *   menu kualitas; null = resolusi asli tertinggi.
 * @returns {{mode:'copy'|'remux'|'transcode-audio'|'transcode', reason:string,
 *   waSafeVideo:boolean, shortSide:number, longSide:number}}
 */
export function decideTikTokOutput(info, targetResolution = null) {
  const width = Number(info?.width) || 0
  const height = Number(info?.height) || 0
  const shortSide = Math.min(width, height)
  const longSide = Math.max(width, height)
  const codec = String(info?.codec || '').toLowerCase()
  const pixFmt = String(info?.pixFmt || '').toLowerCase()
  const fps = parseFrameRate(info?.fps)
  const rotation = ((Number(info?.rotation) || 0) % 360 + 360) % 360
  const target = Number(targetResolution) > 0 ? Math.floor(Number(targetResolution)) : null

  const transcode = reason => ({ mode: 'transcode', reason, waSafeVideo: false, shortSide, longSide })

  if (!width || !height) return transcode('dimensi sumber tidak diketahui')
  if (target && target !== shortSide) {
    // User memilih kualitas tertentu: output harus tepat resolusi itu.
    // (target > shortSide tidak pernah ditawarkan menu; plugin memotongnya
    // ke native sebelum memanggil fungsi ini.)
    return transcode('user meminta ' + target + 'p, sumber ' + shortSide + 'p')
  }
  if (codec !== 'h264') return transcode('codec video ' + (codec || 'tidak diketahui') + ' bukan h264')
  if (pixFmt && pixFmt !== 'yuv420p' && pixFmt !== 'yuvj420p') {
    return transcode('pixel format ' + pixFmt + ' bukan yuv420p')
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    return transcode('dimensi ganjil ' + width + 'x' + height)
  }
  if (longSide > WA_SAFE_MAX_LONG_SIDE) {
    return transcode('sisi terpanjang ' + longSide + 'px melebihi ' + WA_SAFE_MAX_LONG_SIDE + 'px')
  }
  if (fps > WA_SAFE_MAX_FPS + 0.5) {
    return transcode('fps ' + Math.round(fps) + ' melebihi ' + WA_SAFE_MAX_FPS)
  }
  if (rotation !== 0) return transcode('rotasi metadata ' + rotation + ' derajat')

  // Video sudah WA-aman; tinggal audio dan kontainer yang menentukan.
  const audio = audioNeedsReencode(info)
  if (audio.needed) {
    return {
      mode: 'transcode-audio',
      reason: 'video h264 aman, ' + audio.reason,
      waSafeVideo: true,
      shortSide,
      longSide
    }
  }
  if (!isMp4Container(info?.formatName)) {
    return {
      mode: 'remux',
      reason: 'kontainer ' + (info?.formatName || 'tidak diketahui') + ' di-remux ke MP4 tanpa render ulang',
      waSafeVideo: true,
      shortSide,
      longSide
    }
  }
  if (info?.faststart === true) {
    return {
      mode: 'copy',
      reason: 'MP4 h264/yuv420p/AAC faststart, kirim apa adanya',
      waSafeVideo: true,
      shortSide,
      longSide
    }
  }
  // MP4 aman tapi moov belum tentu di depan: remux -c copy +faststart
  // hitungan detik dan menjamin WA bisa memutar progresif.
  return {
    mode: 'remux',
    reason: 'MP4 h264 aman, remux faststart tanpa render ulang',
    waSafeVideo: true,
    shortSide,
    longSide
  }
}

function sourceInfoOf(entry) {
  return entry?.sourceInfo || entry?.info || entry || {}
}

function sourceBitRate(entry, info) {
  const direct = Number(info?.bitRate ?? info?.bitrate ?? entry?.bitRate ?? entry?.bitrate) || 0
  if (direct > 0) return direct
  const fileSize = sourceFileSize(entry, info)
  const duration = Number(info?.duration ?? entry?.duration) || 0
  return fileSize > 0 && duration > 0 ? Math.round(fileSize * 8 / duration) : 0
}

function sourceFileSize(entry, info) {
  return Number(
    entry?.fileSize ?? entry?.sizeBytes ?? info?.fileSize ?? info?.sizeBytes ?? info?.size
  ) || 0
}

/**
 * Ringkasan ranking kualitas satu sumber TikTok. Entry boleh berupa info
 * ffprobe langsung atau { sourceInfo, label, watermark, fileSize }.
 * bitRate dalam bit/detik (ffprobe); bila tidak ada, diperkirakan dari
 * ukuran file / durasi.
 */
export function rankTikTokSource(entry) {
  const info = sourceInfoOf(entry)
  const width = Number(info?.width) || 0
  const height = Number(info?.height) || 0
  const decision = width && height
    ? decideTikTokOutput(info, null)
    : { mode: 'transcode', waSafeVideo: false }
  return {
    width,
    height,
    pixels: width * height,
    shortSide: Math.min(width, height),
    longSide: Math.max(width, height),
    fps: Math.min(parseFrameRate(info?.fps), WA_SAFE_MAX_FPS),
    bitRate: sourceBitRate(entry, info),
    fileSize: sourceFileSize(entry, info),
    mode: decision.mode,
    waSafe: decision.mode !== 'transcode',
    watermark: Boolean(entry?.watermark) ||
      /watermark/i.test(String(entry?.label || info?.label || ''))
  }
}

/**
 * Bandingkan kualitas dua sumber: positif bila `a` lebih baik dari `b`.
 * Urutan: tanpa watermark selalu di atas watermark (berapa pun
 * resolusinya), lalu piksel, sisi pendek, WA-aman (copy/remux/
 * transcode-audio) di atas transcode penuh pada resolusi sama, fps
 * (di-cap 60), bitrate, dan terakhir ukuran file.
 */
export function compareTikTokSources(a, b) {
  const ra = rankTikTokSource(a)
  const rb = rankTikTokSource(b)
  if (ra.watermark !== rb.watermark) return ra.watermark ? -1 : 1
  if (ra.pixels !== rb.pixels) return ra.pixels - rb.pixels
  if (ra.shortSide !== rb.shortSide) return ra.shortSide - rb.shortSide
  if (ra.waSafe !== rb.waSafe) return ra.waSafe ? 1 : -1
  if (ra.fps !== rb.fps) return ra.fps - rb.fps
  if (ra.bitRate !== rb.bitRate) return ra.bitRate - rb.bitRate
  return ra.fileSize - rb.fileSize
}

// TikTok umumnya mentok 1080p sisi pendek. Sumber >=1080p dengan bitrate
// sehat adalah plafon praktis: provider lain hanya layak diunduh bila
// metadata-nya menunjukkan resolusi di atas itu (atau bitrate jauh lebih
// tinggi pada resolusi sama).
export const TIKTOK_QUALITY_CEILING_SHORT_SIDE = 1080
export const TIKTOK_HEALTHY_BITRATE_BPS = 1200000

export function isTikTokQualityCeiling(entry) {
  const rank = rankTikTokSource(entry)
  return rank.shortSide >= TIKTOK_QUALITY_CEILING_SHORT_SIDE &&
    rank.bitRate >= TIKTOK_HEALTHY_BITRATE_BPS
}

/**
 * Apakah metadata provider lain (tanpa mengunduh file-nya) berpotensi
 * mengalahkan sumber terbaik saat ini? Benar bila pikselnya lebih besar,
 * atau resolusi sama tapi bitrate >1,5x. Metadata tanpa dimensi tidak
 * pernah dianggap berpotensi menang.
 */
export function couldTikTokMetadataBeatSource(bestEntry, metadataEntry) {
  const meta = rankTikTokSource(metadataEntry)
  if (!meta.pixels) return false
  if (!bestEntry) return true
  const best = rankTikTokSource(bestEntry)
  if (!best.pixels) return true
  if (meta.pixels > best.pixels) return true
  if (meta.pixels === best.pixels && meta.bitRate > 0 &&
      (best.bitRate <= 0 || meta.bitRate > best.bitRate * 1.5)) {
    return true
  }
  return false
}

/** Urutkan kandidat: label HD dulu, watermark selalu terakhir. */
export function sortTikTokCandidates(candidates) {
  const score = candidate => {
    const label = String(candidate?.label || '').toLowerCase()
    if (/watermark/.test(label)) return 2
    if (/\bhd\b|1080|1440|2160/.test(label)) return 0
    return 1
  }
  return [...(Array.isArray(candidates) ? candidates : [])]
    .filter(candidate => candidate && /^https?:\/\//i.test(String(candidate.url || '')))
    .sort((a, b) => score(a) - score(b))
}
