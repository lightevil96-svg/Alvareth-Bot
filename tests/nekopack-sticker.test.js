import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Regresi crash SIGABRT .neko (live 2026-12-24 16.15–16.16 WIB): plugin
// stiker lama memakai paket formatter yang membawa sharp bersarang 0.30.7
// berdampingan dengan sharp 0.33.5 bot; worker mati native tanpa stack JS
// saat .neko dipakai bergantian dengan .sa. Semua plugin stiker kini wajib
// lewat sticker-engine lokal (satu sharp saja).

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const MIGRATED_PLUGINS = [
  'plugins/maker/bratbahlil.js',
  'plugins/maker/sticker-brat2.js',
  'plugins/random/stiker-nekopack.js',
  'plugins/rpg/koin.js',
  'plugins/sticker/bratanime.js',
  'plugins/sticker/bratcolor.js',
  'plugins/sticker/stickerpack.js',
  'plugins/sticker/telegram.js'
]

const NEKOPACK_CATEGORIES = [
  'smug', 'woof', 'gasm', '8ball', 'goose', 'cuddle', 'avatar', 'slap',
  'v3', 'pat', 'gecg', 'feed', 'fox_girl', 'lizard', 'neko', 'hug',
  'meow', 'kiss', 'wallpaper', 'tickle', 'spank', 'waifu', 'lewd', 'ngif'
]

test('plugin stiker hasil migrasi tidak mengimpor paket formatter lama', async () => {
  for (const file of MIGRATED_PLUGINS) {
    const source = await readFile(join(root, file), 'utf8')
    assert.doesNotMatch(source, /wa-sticker-formatter/, file + ' masih memakai paket lama')
    assert.match(source, /sticker-engine\.js/, file + ' harus memakai sticker-engine lokal')
    assert.match(source, /createStickerFromBuffer/, file + ' harus memakai createStickerFromBuffer')
  }
})

test('nekopack: kategori utuh, timeout, batas ukuran, progress panel', async () => {
  const source = await readFile(join(root, 'plugins/random/stiker-nekopack.js'), 'utf8')
  for (const category of NEKOPACK_CATEGORIES) {
    assert.ok(source.includes("'" + category + "'"), 'kategori hilang: ' + category)
  }
  assert.match(source, /nekos\.life\/api\/v2\/img\//)
  assert.match(source, /AbortController/, 'fetch nekos.life wajib timeout')
  assert.match(source, /10 \* 1024 \* 1024/, 'unduhan gambar wajib dibatasi 10 MB')
  assert.match(source, /res\.ok/, 'respons API wajib divalidasi')
  assert.match(source, /Mengambil gambar', 30/)
  assert.match(source, /Membuat stiker', 70/)
  assert.match(source, /Mengirim stiker', 90/)
  assert.match(source, /categories: \['Anime'\]/)
  assert.match(source, /id: command/)
})

test('konversi buffer gambar lewat engine menghasilkan WebP + EXIF kategori/id', async t => {
  let sharp
  let createStickerFromBuffer
  try {
    sharp = (await import('sharp')).default
    ;({ createStickerFromBuffer } = await import('../plugins/sticker/sticker-engine.js'))
  } catch {
    t.skip('sharp/dependency engine tidak terpasang di lingkungan ini; verifikasi di Chromebook.')
    return
  }

  // Gambar lebar tidak persegi: fit cover harus tetap menghasilkan
  // kanvas persegi 512 (crop tengah, perilaku DEFAULT lama), dan
  // background/quality/categories/id diteruskan ke EXIF.
  const input = await sharp({
    create: { width: 800, height: 400, channels: 4, background: { r: 40, g: 120, b: 220, alpha: 1 } }
  }).png().toBuffer()

  const output = await createStickerFromBuffer(input, {
    fit: 'cover',
    mimeHint: 'image/png',
    packname: 'Alvareth Bot',
    author: 'Nekopack Test',
    categories: ['Anime'],
    id: 'neko',
    quality: 70,
    background: '#ffffff'
  })

  assert.equal(output.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(output.subarray(8, 12).toString('ascii'), 'WEBP')
  const metadata = await sharp(output).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 512)
  assert.equal(metadata.height, 512)
  const text = output.toString('utf8')
  assert.match(text, /Alvareth Bot/)
  assert.match(text, /Nekopack Test/)
  assert.match(text, /Anime/)
  assert.match(text, /"sticker-pack-id":"neko"/)

  // fit contain (FULL lama) pada gambar yang sama juga valid.
  const contained = await createStickerFromBuffer(input, {
    fit: 'contain',
    mimeHint: 'image/png',
    packname: 'Alvareth Bot',
    author: 'Nekopack Test',
    quality: 70
  })
  assert.equal(contained.subarray(8, 12).toString('ascii'), 'WEBP')
  const containedMeta = await sharp(contained).metadata()
  assert.equal(containedMeta.width, 512)
  assert.equal(containedMeta.height, 512)
})
