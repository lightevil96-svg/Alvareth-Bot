import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sanitizeMemeText,
  escapeXml,
  wrapMemeText,
  fitMemeText,
  buildMemeSvg,
  renderMemeImage
} from '../lib/meme-render.js'

// sharp adalah dependency repo, tetapi repo inspeksi bisa saja tanpa
// node_modules. Tes render dilewati rapi bila sharp absen; di Chromebook
// (node_modules terpasang) tes ini harus benar-benar jalan.
let sharp = null
try {
  sharp = (await import('sharp')).default
} catch { /* sharp absen di lingkungan ini */ }

test('sanitize: kapital, emoji dibuang, kontrol jadi spasi, dipotong aman', () => {
  assert.equal(sanitizeMemeText('sing sabar 😌'), 'SING SABAR')
  assert.equal(sanitizeMemeText('  halo\n\tdunia  '), 'HALO DUNIA')
  assert.equal(sanitizeMemeText(''), '')
  assert.equal(sanitizeMemeText(null), '')
  assert.ok(sanitizeMemeText('a'.repeat(500)).length <= 180)
})

test('escapeXml dan SVG: karakter XML tidak merusak overlay', () => {
  assert.equal(escapeXml('a & b <c> "d"'), 'a &amp; b &lt;c&gt; &quot;d&quot;')
  const svg = buildMemeSvg(512, 512, 'A & <B>', '"KUTIP"')
  assert.match(svg, /A &amp; &lt;B&gt;/)
  assert.match(svg, /&quot;KUTIP&quot;/)
  assert.doesNotMatch(svg, /<BAWAH>/)
})

test('wrap/fit: teks sangat panjang maks 3 baris dan font mengecil', () => {
  const long = 'KATA '.repeat(60).trim()
  const lines = wrapMemeText(long, 512 * 0.92, 40)
  assert.ok(lines.length >= 1 && lines.length <= 3)
  assert.ok(lines[lines.length - 1].endsWith('…'))

  const shortFit = fitMemeText('HALO', 512, 512)
  const longFit = fitMemeText(long, 512, 512)
  assert.ok(longFit.fontSize < shortFit.fontSize)
  assert.ok(longFit.lines.length <= 3)
})

async function solidPng(width, height, background) {
  return sharp({
    create: { width, height, channels: 3, background }
  }).png().toBuffer()
}

async function regionBytes(buffer, region) {
  const { data } = await sharp(buffer)
    .extract(region)
    .raw()
    .toBuffer({ resolveWithObject: true })
  return data
}

test('render: teks atas/bawah mengubah piksel dan output PNG valid', async t => {
  if (!sharp) return t.skip('sharp tidak terpasang di lingkungan ini')
  const plain = await solidPng(640, 480, { r: 30, g: 90, b: 160 })
  const rendered = await renderMemeImage(plain, {
    top: 'sing sabar',
    bottom: 'tetap & semangat <terus> 😌'
  })

  const metadata = await sharp(rendered).metadata()
  assert.equal(metadata.format, 'png')
  assert.equal(metadata.width, 640)
  assert.equal(metadata.height, 480)
  assert.ok(rendered.length > 0)

  // Area teks atas dan bawah harus berbeda dari gambar polos.
  const topRegion = { left: 0, top: 0, width: 640, height: 120 }
  const bottomRegion = { left: 0, top: 360, width: 640, height: 120 }
  const plainTop = await regionBytes(plain, topRegion)
  const renderedTop = await regionBytes(rendered, topRegion)
  const plainBottom = await regionBytes(plain, bottomRegion)
  const renderedBottom = await regionBytes(rendered, bottomRegion)
  assert.notDeepEqual(renderedTop, plainTop)
  assert.notDeepEqual(renderedBottom, plainBottom)
})

test('render: satu sisi teks saja dan teks sangat panjang tetap valid', async t => {
  if (!sharp) return t.skip('sharp tidak terpasang di lingkungan ini')
  const plain = await solidPng(400, 400, { r: 200, g: 200, b: 200 })

  const oneSide = await renderMemeImage(plain, { top: '', bottom: 'bawah saja' })
  const oneMeta = await sharp(oneSide).metadata()
  assert.equal(oneMeta.format, 'png')
  // Gambar kecil dinaikkan ke sisi minimum 512 agar teks terbaca.
  assert.equal(Math.max(oneMeta.width, oneMeta.height), 512)

  const longText = await renderMemeImage(plain, {
    top: 'ini teks meme yang sangat panjang sekali sampai harus dibungkus beberapa baris dan dipotong dengan aman',
    bottom: 'x'.repeat(300)
  })
  const longMeta = await sharp(longText).metadata()
  assert.equal(longMeta.format, 'png')
  assert.ok(longText.length > 0)
})

test('render: teks kosong dua-duanya mengembalikan gambar apa adanya', async t => {
  if (!sharp) return t.skip('sharp tidak terpasang di lingkungan ini')
  const plain = await solidPng(320, 240, { r: 10, g: 20, b: 30 })
  const rendered = await renderMemeImage(plain, { top: '😌', bottom: '  ' })
  assert.deepEqual(rendered, plain)
})

test('render: buffer kosong ditolak dengan error jelas', async () => {
  await assert.rejects(() => renderMemeImage(Buffer.alloc(0), { top: 'x' }), /kosong/)
})
