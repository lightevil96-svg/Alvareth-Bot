import { sticker } from '../../lib/sticker.js'
import { resolveCommandMediaInfo } from '../../lib/simple.js'
import axios from 'axios'
import FormData from 'form-data'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'

// Sticker meme — `.smeme <teks atas>|<teks bawah>`.
//
// Media diambil lewat resolveCommandMediaInfo(): reply gambar ATAU gambar
// dengan caption perintah. Jangan kembali membaca mimetype dari node
// serializer reply saja — node itu bisa kehilangan mimetype padahal
// medianya ada di payload mentah/cache, dan perintah lalu ditolak
// "Balas media dengan perintah" (kejadian live 2026-12-24).

function shortError(error) {
  return String(error?.message || error || 'kesalahan tidak diketahui')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

async function uguu(filePath) {
  const form = new FormData()
  form.append('files[]', fs.createReadStream(filePath))
  let data
  try {
    ;({ data } = await axios.post('https://uguu.se/upload', form, {
      headers: { ...form.getHeaders() },
      timeout: 60000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity
    }))
  } catch (error) {
    throw new Error('Upload gambar ke uguu.se gagal: ' + shortError(error))
  }
  const url = data?.files?.[0]?.url
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
    throw new Error('Upload gambar ke uguu.se gagal: respons tidak berisi URL gambar.')
  }
  return url
}

let handler = async (m, { conn, text, usedPrefix, command, progress }) => {
  const prog = progress || m.progress || null
  const setStage = (stage, percent) => {
    try { prog?.update?.(stage, percent) } catch { /* progress tidak boleh menggagalkan fitur */ }
  }
  let stage = 'Membaca media'
  let tempFile = null

  try {
    setStage(stage, 10)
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

    stage = 'Mengunduh media'
    setStage(stage, 30)
    const mediaBuffer = await media.download()
    if (!mediaBuffer || !mediaBuffer.length) {
      throw new Error('Media tidak berhasil diunduh dari WhatsApp. Kirim ulang gambarnya lalu coba lagi.')
    }

    const [atas, bawah] = String(text || '').split('|').map(part => part.trim())
    const ext = (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'png'
    const tempDir = path.join(os.tmpdir(), 'alvareth-bot')
    fs.mkdirSync(tempDir, { recursive: true })
    tempFile = path.join(tempDir, `smeme-${Date.now()}-${randomUUID()}.${ext}`)
    fs.writeFileSync(tempFile, mediaBuffer)

    stage = 'Membuat meme'
    setStage(stage, 60)
    const url = await uguu(tempFile)

    let stiker
    try {
      if (mime.startsWith('image/')) {
        const memeUrl = `https://api.memegen.link/images/custom/${encodeURIComponent(atas || ' ')}/${encodeURIComponent(bawah || ' ')}.png?background=${encodeURIComponent(url)}`
        stiker = await sticker(false, memeUrl, 'Alvareth Bot', 'ʙy ʟɪɢʜᴛ ᴠ')
      } else {
        // Perilaku lama untuk media bukan gambar (mis. video): stiker biasa
        // dari media aslinya, tanpa teks meme.
        stiker = await sticker(false, url, 'Alvareth Bot', 'ʙy ʟɪɢʜᴛ ᴠ')
      }
    } catch (error) {
      throw new Error('Gagal membuat stiker meme: ' + shortError(error))
    }
    if (!stiker || !stiker.length) {
      throw new Error('Gagal membuat stiker meme: hasil konversi kosong.')
    }

    stage = 'Mengirim stiker'
    setStage(stage, 90)
    await conn.sendFile(m.chat, stiker, '', '', m, '')
  } catch (error) {
    try { prog?.fail?.(shortError(error)) } catch { /* abaikan */ }
    throw error
  } finally {
    if (tempFile) {
      try { fs.rmSync(tempFile, { force: true }) } catch { /* sudah hilang tidak apa-apa */ }
    }
  }
}

handler.help = ['smeme <teks atas>|<teks bawah>']
handler.tags = ['sticker']
handler.command = /^(smeme)$/i
handler.limit = true

export default handler
