// Render teks meme LOKAL (sharp + overlay SVG) untuk `.smeme`.
//
// Sebelumnya .smeme mengunggah gambar user ke uguu.se lalu meminta
// api.memegen.link merender teksnya. Di Chromebook user, DNS ke uguu.se
// gagal (getaddrinfo EAI_AGAIN) sehingga fitur mati total, dan gambar user
// juga tidak seharusnya dikirim ke pihak ketiga hanya untuk diberi teks.
// Modul ini menggambar teks atas/bawah gaya meme klasik langsung di bot.
//
// sharp diimpor malas (dynamic import) agar helper teks murni di bawah bisa
// dites di lingkungan tanpa node_modules; renderMemeImage() melempar error
// jelas bila sharp tidak terpasang.

const MAX_SIDE = 1024
const MIN_SIDE = 512
const MAX_LINES = 3
const MAX_TEXT_CHARS = 180

// Emoji/pictograph dibuang: font sans di Linux container (DejaVu Sans)
// tidak punya glyph emoji berwarna, hasilnya kotak tofu di stiker.
// Teks meme tetap terbaca tanpa emoji; karakter unicode lain dipertahankan.
const EMOJI_PATTERN = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{20E3}]/gu

export function sanitizeMemeText(value) {
  return String(value ?? '')
    .replace(EMOJI_PATTERN, ' ')
    // Karakter kontrol (termasuk newline/tab) jadi spasi.
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS)
    .trim()
    .toUpperCase()
}

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// Lebar rata-rata glyph huruf kapital bold DejaVu Sans ≈ 0,75 × ukuran
// font; dipakai 0,78 agar teks + outline tidak terpotong di tepi gambar
// (terverifikasi visual: faktor 0,62 membuat teks bawah melebar keluar).
function estimateTextWidth(text, fontSize) {
  return text.length * fontSize * 0.78
}

export function wrapMemeText(text, maxWidth, fontSize) {
  const words = String(text).split(' ').filter(Boolean)
  if (!words.length) return []
  const lines = []
  let current = ''
  for (const word of words) {
    const candidate = current ? current + ' ' + word : word
    if (estimateTextWidth(candidate, fontSize) <= maxWidth || !current) {
      current = candidate
    } else {
      lines.push(current)
      current = word
    }
    if (lines.length >= MAX_LINES) break
  }
  if (current && lines.length < MAX_LINES) lines.push(current)
  // Teks yang tidak muat dalam MAX_LINES dipotong aman dengan elipsis.
  const joined = lines.join(' ')
  if (joined.length < String(text).length && lines.length) {
    let last = lines[lines.length - 1]
    while (last.length > 1 && estimateTextWidth(last + '…', fontSize) > maxWidth) {
      last = last.slice(0, -1).trimEnd()
    }
    lines[lines.length - 1] = last + '…'
  }
  return lines
}

// Pilih ukuran font terbesar yang membuat teks muat <= MAX_LINES baris
// dalam lebar gambar dan tidak memakan lebih dari ~32% tinggi gambar.
export function fitMemeText(text, width, height) {
  const maxWidth = width * 0.92
  const maxBlockHeight = height * 0.32
  let fontSize = Math.max(16, Math.round(width * 0.11))
  const minFontSize = Math.max(12, Math.round(width * 0.035))
  while (fontSize > minFontSize) {
    const lines = wrapMemeText(text, maxWidth, fontSize)
    const longestWord = Math.max(...String(text).split(' ').map(w => w.length), 1)
    const wordFits = estimateTextWidth('X'.repeat(longestWord), fontSize) <= maxWidth
    if (wordFits && lines.length <= MAX_LINES &&
        lines.length * fontSize * 1.15 <= maxBlockHeight) {
      return { fontSize, lines }
    }
    fontSize = Math.round(fontSize * 0.9)
  }
  return { fontSize: minFontSize, lines: wrapMemeText(text, maxWidth, minFontSize) }
}

function textBlockSvg(text, width, height, position) {
  if (!text) return ''
  const { fontSize, lines } = fitMemeText(text, width, height)
  const lineHeight = fontSize * 1.15
  const margin = Math.round(height * 0.03)
  const strokeWidth = Math.max(2, Math.round(fontSize / 7))
  return lines.map((line, index) => {
    const y = position === 'top'
      ? margin + fontSize + index * lineHeight
      : height - margin - (lines.length - 1 - index) * lineHeight
    return '<text x="' + Math.round(width / 2) + '" y="' + Math.round(y) + '"' +
      ' font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif"' +
      ' font-size="' + fontSize + '" font-weight="bold"' +
      ' fill="#ffffff" stroke="#000000" stroke-width="' + strokeWidth + '"' +
      ' stroke-linejoin="round" paint-order="stroke" text-anchor="middle">' +
      escapeXml(line) + '</text>'
  }).join('')
}

export function buildMemeSvg(width, height, top, bottom) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
    textBlockSvg(top, width, height, 'top') +
    textBlockSvg(bottom, width, height, 'bottom') +
    '</svg>'
}

/**
 * Gambar teks meme di atas buffer gambar, sepenuhnya lokal.
 * @param {Buffer|Uint8Array} buffer gambar sumber (jpg/png/webp/gif frame pertama)
 * @param {{top?: string, bottom?: string}} text teks atas/bawah
 * @returns {Promise<Buffer>} PNG siap dijadikan stiker; bila kedua teks
 *   kosong setelah sanitasi, buffer asli dikembalikan apa adanya.
 */
export async function renderMemeImage(buffer, { top = '', bottom = '' } = {}) {
  if (!buffer || !buffer.length) throw new Error('Gambar meme kosong.')
  const topText = sanitizeMemeText(top)
  const bottomText = sanitizeMemeText(bottom)
  if (!topText && !bottomText) return Buffer.from(buffer)

  let sharp
  try {
    sharp = (await import('sharp')).default
  } catch {
    throw new Error('Renderer meme lokal (sharp) tidak tersedia di bot ini.')
  }

  let image
  try {
    image = sharp(Buffer.from(buffer), { animated: false }).rotate()
    const metadata = await image.metadata()
    if (!metadata.width || !metadata.height) {
      throw new Error('dimensi gambar tidak terbaca')
    }
    // Orientasi EXIF 5-8 menukar lebar/tinggi setelah rotate().
    const swapped = metadata.orientation >= 5 && metadata.orientation <= 8
    const srcWidth = swapped ? metadata.height : metadata.width
    const srcHeight = swapped ? metadata.width : metadata.height
    const longest = Math.max(srcWidth, srcHeight)
    const scale = longest > MAX_SIDE
      ? MAX_SIDE / longest
      : longest < MIN_SIDE ? MIN_SIDE / longest : 1
    const width = Math.max(1, Math.round(srcWidth * scale))
    const height = Math.max(1, Math.round(srcHeight * scale))

    const svg = buildMemeSvg(width, height, topText, bottomText)
    return await image
      .resize(width, height)
      .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
      .png()
      .toBuffer()
  } catch (error) {
    if (/Renderer meme lokal/.test(error?.message || '')) throw error
    throw new Error('Render meme lokal gagal: ' +
      String(error?.message || error).replace(/\s+/g, ' ').slice(0, 160))
  }
}
