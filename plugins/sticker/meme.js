import { resolveCommandMediaInfo } from '../../lib/simple.js'
import { renderMemeImage } from '../../lib/meme-render.js'
import { createStickerFromBuffer } from './sticker-engine.js'

// Sticker meme — `.smeme <teks atas>|<teks bawah>`.
//
// Media diambil lewat resolveCommandMediaInfo(): reply gambar ATAU gambar
// dengan caption perintah. Jangan kembali membaca mimetype dari node
// serializer reply saja — node itu bisa kehilangan mimetype padahal
// medianya ada di payload mentah/cache, dan perintah lalu ditolak
// "Balas media dengan perintah" (kejadian live 2026-12-24).
//
// Teks meme dirender LOKAL (lib/meme-render.js, sharp + SVG) dan stiker
// dibuat engine lokal yang sama dengan .s/.sa. Dulu gambar user diunggah
// ke uguu.se lalu dirender api.memegen.link; DNS ke uguu.se gagal dari
// Chromebook user (EAI_AGAIN, live 2026-12-24 16.12) dan gambar user
// memang tidak seharusnya dikirim ke pihak ketiga untuk diberi teks.
// lib/sticker.js lama juga tidak dipakai: jalur pertamanya mengunggah
// buffer ke layanan stiker pihak ketiga.

function shortError(error) {
  return String(error?.message || error || 'kesalahan tidak diketahui')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

let handler = async (m, { conn, text, usedPrefix, command, progress }) => {
  const prog = progress || m.progress || null
  const setStage = (stage, percent) => {
    try { prog?.update?.(stage, percent) } catch { /* progress tidak boleh menggagalkan fitur */ }
  }

  try {
    setStage('Membaca media', 10)
    const media = await resolveCommandMediaInfo(m, conn)
    if (!media) {
      throw new Error(
        'Tidak ada media yang bisa dijadikan meme.\n\n' +
        'Cara pakai:\n' +
        '1. Balas gambar dengan *' + usedPrefix + command + ' teks atas|teks bawah*\n' +
        '2. Atau kirim gambar dengan caption *' + usedPrefix + command + ' teks atas|teks bawah*'
      )
    }
    const mime = media.mime || ''

    try { await m.react('🕒') } catch { /* reaksi opsional */ }

    setStage('Mengunduh media', 30)
    const mediaBuffer = await media.download()
    if (!mediaBuffer || !mediaBuffer.length) {
      throw new Error('Media tidak berhasil diunduh dari WhatsApp. Kirim ulang gambarnya lalu coba lagi.')
    }

    const [atas, bawah] = String(text || '').split('|').map(part => part.trim())

    setStage('Membuat meme (lokal)', 60)
    let stickerSource = Buffer.from(mediaBuffer)
    let mimeHint = mime
    if (mime.startsWith('image/')) {
      try {
        stickerSource = await renderMemeImage(mediaBuffer, { top: atas, bottom: bawah })
      } catch (error) {
        throw new Error(shortError(error))
      }
      // Render menghasilkan PNG; tanpa teks buffer asli dikembalikan apa
      // adanya, jadi mimeHint hanya diganti bila hasil benar-benar PNG.
      if (stickerSource !== mediaBuffer &&
          stickerSource.subarray(0, 4).toString('hex') === '89504e47') {
        mimeHint = 'image/png'
      }
    }
    // Media bukan gambar (mis. video): perilaku lama dipertahankan —
    // stiker biasa dari media aslinya, tanpa teks meme, tetap lokal.

    let stiker
    try {
      stiker = await createStickerFromBuffer(stickerSource, {
        mimeHint,
        mediaType: media.type,
        packname: 'Alvareth Bot',
        author: 'ʙy ʟɪɢʜᴛ ᴠ'
      })
    } catch (error) {
      throw new Error('Gagal membuat stiker meme: ' + shortError(error))
    }
    if (!stiker || !stiker.length) {
      throw new Error('Gagal membuat stiker meme: hasil konversi kosong.')
    }

    setStage('Mengirim stiker', 90)
    await conn.sendMessage(m.chat, {
      sticker: stiker,
      mimetype: 'image/webp'
    })
  } catch (error) {
    try { prog?.fail?.(shortError(error)) } catch { /* abaikan */ }
    throw error
  }
}

handler.help = ['smeme <teks atas>|<teks bawah>']
handler.tags = ['sticker']
handler.command = /^(smeme)$/i
handler.limit = true

export default handler
