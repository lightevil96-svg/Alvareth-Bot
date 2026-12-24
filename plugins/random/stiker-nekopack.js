/*
Fitur : Stiker nekopack
type : plugins esm
sumber : https://whatsapp.com/channel/0029VbAYjQgKrWQulDTYcg2K

Catatan 2026-12-24: plugin ini dulu memakai paket formatter stiker lama, yang
membawa sharp bersarang 0.30.7 berdampingan dengan sharp 0.33.5 bot.
Worker bot mati SIGABRT berulang saat .neko dipakai bergantian dengan
fitur sharp 0.33 (.sa/.s/.smeme) — crash native tanpa stack JS. Stiker
kini dibuat sticker-engine lokal yang sama dengan .s/.sa/.smeme, gambar
diunduh sebagai buffer dengan timeout + batas 10 MB.
*/

import fetch from 'node-fetch'
import { createStickerFromBuffer } from '../sticker/sticker-engine.js'

const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30000

const available = [
  'smug', 'woof', 'gasm', '8ball', 'goose', 'cuddle', 'avatar', 'slap',
  'v3', 'pat', 'gecg', 'feed', 'fox_girl', 'lizard', 'neko', 'hug',
  'meow', 'kiss', 'wallpaper', 'tickle', 'spank', 'waifu', 'lewd', 'ngif'
]

async function fetchWithTimeout(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetch(url, { signal: controller.signal })
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('nekos.life tidak merespons dalam 30 detik. Coba lagi nanti.')
    }
    throw new Error('Gagal menghubungi nekos.life: ' + (error?.message || error))
  } finally {
    clearTimeout(timer)
  }
}

async function downloadImageBuffer(url) {
  const res = await fetchWithTimeout(url)
  if (!res.ok) throw new Error('Gagal mengunduh gambar nekos.life: HTTP ' + res.status)
  const contentType = String(res.headers.get('content-type') || '').toLowerCase()
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw new Error('Gambar nekos.life terlalu besar (' + Math.ceil(declared / 1024 / 1024) + ' MB, batas 10 MB).')
  }

  const chunks = []
  let total = 0
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of res.body) {
      total += chunk.length
      if (total > MAX_IMAGE_BYTES) {
        throw new Error('Gambar nekos.life melebihi batas 10 MB.')
      }
      chunks.push(Buffer.from(chunk))
    }
  } else {
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new Error('Gambar nekos.life melebihi batas 10 MB.')
    }
    chunks.push(buffer)
    total = buffer.length
  }
  if (!total) throw new Error('Gambar nekos.life kosong.')
  return { buffer: Buffer.concat(chunks, total), contentType }
}

let handler = async (m, { conn, command, progress }) => {
  const prog = progress || m.progress || null
  const setStage = (stage, percent) => {
    try { prog?.update?.(stage, percent) } catch { /* progress tidak boleh menggagalkan fitur */ }
  }

  if (!available.includes(command)) return m.reply('Kategori tidak tersedia.')

  try {
    setStage('Mengambil gambar', 30)
    const res = await fetchWithTimeout(`https://nekos.life/api/v2/img/${command}`)
    if (!res.ok) throw new Error('API nekos.life gagal: HTTP ' + res.status)
    const data = await res.json().catch(() => null)
    const url = data?.url
    if (!url || typeof url !== 'string') {
      throw new Error('API nekos.life tidak mengembalikan URL gambar.')
    }

    const { buffer, contentType } = await downloadImageBuffer(url)

    setStage('Membuat stiker', 70)
    // Kategori GIF/video (ngif, lewd, dll) ditangani engine yang sama:
    // mimeHint dari content-type, deteksi signature file tetap utama.
    const stiker = await createStickerFromBuffer(buffer, {
      fit: 'contain',
      mimeHint: contentType,
      packname: 'Alvareth Bot',
      author: 'ʙy ʟɪɢʜᴛ ᴠ',
      categories: ['Anime'],
      id: command,
      quality: 70
    })

    setStage('Mengirim stiker', 90)
    await conn.sendMessage(m.chat, { sticker: stiker }, { quoted: m })
  } catch (error) {
    try { prog?.fail?.(String(error?.message || error).slice(0, 200)) } catch { /* abaikan */ }
    throw error
  }
}

handler.command = /^(smug|woof|gasm|8ball|goose|cuddle|avatar|slap|v3|pat|gecg|feed|fox_girl|lizard|neko|hug|meow|kiss|wallpaper|tickle|spank|waifu|lewd|ngif)$/i
handler.tags = ['random']
handler.help = [...available]
handler.categories = available

export default handler
