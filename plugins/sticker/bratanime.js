import { createStickerFromBuffer } from './sticker-engine.js'

let handler = async (m, { conn, text }) => {
  try {
    if (!text) throw `Masukkan teks\nContoh: .bratanime halo hilman`

    const url = `https://api.nexray.web.id/maker/bratanime?text=${encodeURIComponent(text)}`
    
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error('API bratanime gagal: HTTP ' + res.status)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (!buffer.length) throw new Error('API bratanime mengembalikan gambar kosong.')

    const stickerBuffer = await createStickerFromBuffer(buffer, {
      fit: 'contain',
      mimeHint: res.headers.get('content-type') || 'image/png',
      packname: 'ᴀʟᴠᴀʀᴇᴛʜ ʙᴏᴛ',
      author: 'ʙy ʟɪɢʜᴛ ᴠ',
      categories: ['✨'],
      id: '.',
      quality: 70,
      background: null
    })

    await conn.sendFile(m.chat, stickerBuffer, 'sticker.webp', '', m)

  } catch (e) {
    console.error(e)
    m.reply('Terjadi kesalahan saat membuat sticker')
  }
}

handler.help = ['bratanime']
handler.tags = ['sticker']
handler.command = /^bratanime$/i
handler.limit = true

export default handler