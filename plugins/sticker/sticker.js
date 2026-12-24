import {
  getQuotedStanzaId,
  resolveQuotedMediaInfo,
  downloadQuotedMedia,
  getDirectMediaInfo,
  downloadDirectMedia
} from '../../lib/simple.js'
import { createStickerFromBuffer, stickerLimits } from './sticker-engine.js'
import { planStickerVideo } from '../../lib/sticker-duration.js'

let handler = async (m, { conn, args = [], usedPrefix = '.', command = 's', progress }) => {
  const prog = progress || m.progress || null
  let stage = 'membaca pesan'
  let mediaType = ''
  let mime = ''
  let inputBytes = 0

  const react = async emoji => {
    try {
      await conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } })
    } catch (error) {
      console.warn('[STICKER] Gagal mengirim reaksi:', error?.message || error)
    }
  }

  // Do not quote the source message here. A quoted image/link can carry
  // externalAdReply metadata and recreate the unwanted GitHub preview.
  const sendText = async text => conn.sendMessage(m.chat, { text })

  try {
    stage = 'membaca media yang direply'
    prog?.update('Membaca media', 5)
    let q = null
    try { q = m.quoted } catch (error) {
      console.warn('[STICKER] Serializer reply gagal:', error?.message || error)
    }

    const stanzaId = getQuotedStanzaId(m)
    const hasReply = Boolean(stanzaId || q)
    const quotedInfo = await resolveQuotedMediaInfo(m, conn)

    const safeGet = (getter, fallback = '') => {
      try { return getter() ?? fallback } catch { return fallback }
    }
    // Caption media dibaca dari payload mentah (getDirectMediaInfo):
    // serializer bisa kehilangan node/mimetype untuk pesan sendiri
    // (deviceSentMessage), sama seperti kegagalan .sa caption video.
    const directInfo = safeGet(() => getDirectMediaInfo(m), null)
    const directType = String(directInfo?.type || safeGet(() => m.mediaType) || safeGet(() => m.mtype))
    mediaType = String(
      quotedInfo?.type ||
      // Caption media tanpa media reply: tipe direct menang atas tipe
      // pesan yang dibalas (mis. video caption .sa/.s membalas teks).
      (!quotedInfo && directInfo ? directType : '') ||
      safeGet(() => q?.mediaType) ||
      safeGet(() => q?.mtype) ||
      directType
    )
    const mediaNode = quotedInfo?.media ||
      (!quotedInfo && directInfo ? directInfo.media : null) ||
      safeGet(() => q?.msg, null) ||
      q ||
      directInfo?.media ||
      safeGet(() => m.msg, null) ||
      m
    mime = String(
      quotedInfo?.mime ||
      safeGet(() => mediaNode?.mimetype) ||
      safeGet(() => q?.mimetype) ||
      directInfo?.mime ||
      safeGet(() => m.mimetype) ||
      (/^imageMessage$/i.test(mediaType) ? 'image' : '') ||
      (/^(video|ptv)Message$/i.test(mediaType) ? 'video' : '')
    ).toLowerCase()

    const isVideo = /^video\//i.test(mime) ||
      /^(video|ptv)Message$/i.test(mediaType)
    const isImage = /^image\//i.test(mime) ||
      mime === 'image' ||
      /^imageMessage$/i.test(mediaType)

    console.log('[STICKER] Media terdeteksi', JSON.stringify({
      hasReply,
      stanzaId: stanzaId ? 'ada' : 'tidak ada',
      mediaType: mediaType || null,
      mime: mime || null,
      quotedInfo: Boolean(quotedInfo),
      directSource: directInfo?.source || null
    }))

    if (!isImage && !isVideo) {
      prog?.fail('Bukan gambar/video yang bisa dijadikan stiker.')
      await react('❌')
      return sendText(hasReply
        ? '❌ Pesan yang dibalas terdeteksi, tetapi bukan gambar/video yang bisa dijadikan stiker. Coba reply langsung ke foto atau video aslinya.'
        : 'Balas foto/video dengan command *' + usedPrefix + command + '*, atau kirim foto dengan caption *' + usedPrefix + command + '*.')
    }

    if (isVideo) {
      const seconds = Number(
        mediaNode?.seconds ??
        safeGet(() => q?.seconds) ??
        safeGet(() => quotedInfo?.media?.seconds) ??
        0
      )
      // Video lebih panjang dari batas tidak ditolak: engine memotongnya
      // dengan ffmpeg -t maxVideoSeconds, jadi 10 detik pertama yang dipakai.
      const plan = planStickerVideo(seconds, stickerLimits.maxVideoSeconds)
      if (plan.trimSeconds) {
        console.log('[STICKER] Video ' + plan.originalSeconds + ' detik dipotong menjadi ' +
          plan.trimSeconds + ' detik pertama untuk stiker animasi.')
      }
    }

    stage = 'mengunduh media'
    prog?.update('Mengunduh media', 20)
    await react('🕒')
    let buffer = null

    if (hasReply || quotedInfo) {
      buffer = await downloadQuotedMedia(m, conn)
      if (!buffer && typeof q?.download === 'function') {
        try { buffer = await q.download() } catch (error) {
          console.warn('[STICKER] Fallback q.download gagal:', error?.message || error)
        }
      }
    }
    if (!buffer && directInfo) {
      // Caption media: node raw/cache/refresh, bukan hanya m.download().
      buffer = await downloadDirectMedia(m, conn)
    }

    if (!buffer || !(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array) || !buffer.length) {
      throw new Error('Media tidak berhasil diunduh dari WhatsApp (media mungkin kedaluwarsa atau tidak bisa diakses). Kirim ulang foto/videonya — caption ' + usedPrefix + command + ' tetap didukung, atau balas media baru itu dengan ' + usedPrefix + command + '.')
    }

    inputBytes = buffer.length
    if (inputBytes > stickerLimits.maxInputBytes) {
      throw new Error('Ukuran media melebihi batas ' + Math.round(stickerLimits.maxInputBytes / 1024 / 1024) + ' MB.')
    }

    stage = 'mengonversi ke WebP'
    prog?.update('Mengonversi ke stiker', 70)
    const [packnameRaw, ...authorParts] = args.join(' ').split('|')
    const packname = (packnameRaw || global.stickpack || 'Alvareth Bot').trim()
    const author = (authorParts.join('|') || global.stickauth || '').trim()
    const stickerBuffer = await createStickerFromBuffer(Buffer.from(buffer), {
      mimeHint: mime,
      mediaType,
      packname,
      author
    })

    stage = 'mengirim stiker ke WhatsApp'
    prog?.update('Mengirim stiker', 90)
    // Send the sticker as a native media message, without quoting the original
    // link/media. This avoids the old sendFile preview metadata path entirely.
    await conn.sendMessage(m.chat, {
      sticker: stickerBuffer,
      mimetype: 'image/webp'
    })

    prog?.finish('Stiker terkirim.')
    await react('✨')
    console.log('[STICKER] Berhasil', JSON.stringify({
      mediaType,
      mime: mime || null,
      inputBytes,
      outputBytes: stickerBuffer.length
    }))
  } catch (error) {
    prog?.update({ stage: 'Gagal saat ' + stage })
    prog?.fail(String(error?.message || error || 'Stiker gagal dibuat.').split('\n')[0])
    const detail = String(error?.message || error || 'Kesalahan tidak diketahui')
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL disamarkan]')
      .replace(/\s+/g, ' ')
      .slice(0, 500)

    console.error('[STICKER] GAGAL', JSON.stringify({
      stage,
      mediaType: mediaType || null,
      mime: mime || null,
      inputBytes,
      error: detail
    }), error?.stack || '')

    await react('❌')
    try {
      await sendText('❌ Stiker gagal dibuat pada tahap: ' + stage + '.\nDetail: ' + detail)
    } catch (sendError) {
      console.error('[STICKER] Gagal mengirim pesan diagnostik:', sendError?.stack || sendError)
    }
  }
}

handler.help = ['sticker [packname|author]']
handler.tags = ['sticker']
handler.command = /^s(tic?ker)?(gif)?$/i
handler.register = false

export default handler
