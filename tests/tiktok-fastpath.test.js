import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideTikTokOutput,
  rankTikTokSource,
  compareTikTokSources,
  isTikTokQualityCeiling,
  couldTikTokMetadataBeatSource,
  sortTikTokCandidates,
  parseFrameRate
} from '../lib/tiktok-fastpath.js'

const waSafe = {
  codec: 'h264',
  pixFmt: 'yuv420p',
  width: 720,
  height: 1280,
  fps: 30,
  rotation: 0,
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  faststart: false,
  audioCodec: 'aac',
  audioChannels: 2,
  audioChannelLayout: 'stereo',
  audioSampleRate: 44100
}

test('MP4 h264 yuv420p AAC tanpa faststart cukup remux, bukan render ulang', () => {
  const decision = decideTikTokOutput(waSafe)
  assert.equal(decision.mode, 'remux')
  assert.equal(decision.waSafeVideo, true)
})

test('MP4 h264 faststart dikirim apa adanya (copy)', () => {
  assert.equal(decideTikTokOutput({ ...waSafe, faststart: true }).mode, 'copy')
})

test('kontainer bukan MP4 tapi codec aman cukup remux', () => {
  assert.equal(decideTikTokOutput({ ...waSafe, formatName: 'matroska,webm' }).mode, 'remux')
})

test('tanpa audio tetap remux/copy', () => {
  const noAudio = { ...waSafe, audioCodec: null, audioChannels: 0, audioChannelLayout: '' }
  assert.equal(decideTikTokOutput(noAudio).mode, 'remux')
  assert.equal(decideTikTokOutput({ ...noAudio, faststart: true }).mode, 'copy')
})

test('codec bukan h264 (hevc/av1/vp9) wajib transcode', () => {
  for (const codec of ['hevc', 'av1', 'vp9']) {
    assert.equal(decideTikTokOutput({ ...waSafe, codec }).mode, 'transcode', codec)
  }
})

test('h264 + audio opus cukup encode ulang audio saja', () => {
  const decision = decideTikTokOutput({
    ...waSafe,
    audioCodec: 'opus',
    audioChannelLayout: 'stereo',
    audioSampleRate: 48000
  })
  assert.equal(decision.mode, 'transcode-audio')
  assert.equal(decision.waSafeVideo, true)
})

test('layout audio SL+SR yang dulu membuat encoder AAC abort masuk transcode-audio', () => {
  const decision = decideTikTokOutput({
    ...waSafe,
    audioChannelLayout: '2 channels (SL+SR)'
  })
  assert.equal(decision.mode, 'transcode-audio')
})

test('audio AAC surround / sample rate tinggi masuk transcode-audio', () => {
  assert.equal(decideTikTokOutput({
    ...waSafe, audioChannels: 6, audioChannelLayout: '5.1'
  }).mode, 'transcode-audio')
  assert.equal(decideTikTokOutput({
    ...waSafe, audioSampleRate: 96000
  }).mode, 'transcode-audio')
})

test('dimensi ganjil, fps 120, rotasi, pix_fmt 10-bit, sisi >1920 wajib transcode', () => {
  assert.equal(decideTikTokOutput({ ...waSafe, width: 719 }).mode, 'transcode')
  assert.equal(decideTikTokOutput({ ...waSafe, fps: 120 }).mode, 'transcode')
  assert.equal(decideTikTokOutput({ ...waSafe, rotation: 90 }).mode, 'transcode')
  assert.equal(decideTikTokOutput({ ...waSafe, pixFmt: 'yuv420p10le' }).mode, 'transcode')
  assert.equal(decideTikTokOutput({ ...waSafe, width: 2160, height: 3840 }).mode, 'transcode')
})

test('target resolusi menu kualitas yang beda dari sumber wajib transcode', () => {
  assert.equal(decideTikTokOutput(waSafe, 480).mode, 'transcode')
  // Target sama dengan sisi pendek sumber tetap fast-path.
  assert.equal(decideTikTokOutput(waSafe, 720).mode, 'remux')
})

test('ranking: 1080p bitrate rendah mengalahkan 720p bitrate tinggi', () => {
  const hd1080 = { ...waSafe, width: 1080, height: 1920, bitRate: 1500000 }
  const hd720 = { ...waSafe, bitRate: 8000000 }
  assert.ok(compareTikTokSources(hd1080, hd720) > 0)
  assert.ok(compareTikTokSources(hd720, hd1080) < 0)
})

test('ranking: resolusi sama, bitrate lebih tinggi menang', () => {
  const high = { ...waSafe, width: 1080, height: 1920, bitRate: 6000000 }
  const low = { ...waSafe, width: 1080, height: 1920, bitRate: 2500000 }
  assert.ok(compareTikTokSources(high, low) > 0)
})

test('ranking: WA-aman mengalahkan transcode penuh pada resolusi sama', () => {
  const safe = { ...waSafe, width: 1080, height: 1920, bitRate: 2000000 }
  const hevc = { ...waSafe, width: 1080, height: 1920, codec: 'hevc', bitRate: 9000000 }
  assert.equal(rankTikTokSource(safe).waSafe, true)
  assert.equal(rankTikTokSource(hevc).waSafe, false)
  assert.ok(compareTikTokSources(safe, hevc) > 0)
  // Tapi resolusi lebih tinggi tetap menang walau harus transcode.
  const hevc1080 = { ...hevc }
  const safe720 = { ...waSafe, bitRate: 9000000 }
  assert.ok(compareTikTokSources(hevc1080, safe720) > 0)
})

test('ranking: fps di-cap 60 lalu ukuran file jadi penentu akhir', () => {
  const fps60 = { ...waSafe, fps: 60, bitRate: 3000000 }
  const fps120 = { ...waSafe, fps: 120, bitRate: 3000000 }
  // 120fps wajib transcode (tidak WA-aman) sehingga kalah dari 60fps aman.
  assert.ok(compareTikTokSources(fps60, fps120) > 0)
  const bigger = { sourceInfo: { ...waSafe, bitRate: 3000000 }, fileSize: 20000000 }
  const smaller = { sourceInfo: { ...waSafe, bitRate: 3000000 }, fileSize: 10000000 }
  assert.ok(compareTikTokSources(bigger, smaller) > 0)
})

test('ranking: watermark selalu kalah dari sumber bersih lebih kecil', () => {
  const clean720 = { sourceInfo: { ...waSafe }, label: 'Standard' }
  const watermark1080 = {
    sourceInfo: { ...waSafe, width: 1080, height: 1920, bitRate: 9000000 },
    label: 'HD watermark'
  }
  assert.ok(compareTikTokSources(clean720, watermark1080) > 0)
  assert.ok(compareTikTokSources(watermark1080, clean720) < 0)
  assert.equal(rankTikTokSource(watermark1080).watermark, true)
})

test('ranking: bitrate diperkirakan dari ukuran file/durasi bila ffprobe kosong', () => {
  const rank = rankTikTokSource({
    sourceInfo: { ...waSafe, duration: 10 },
    fileSize: 5000000
  })
  assert.equal(rank.bitRate, 4000000)
  assert.equal(rank.pixels, 720 * 1280)
  assert.equal(rank.shortSide, 720)
})

test('plafon kualitas: >=1080p sisi pendek + bitrate sehat', () => {
  assert.equal(isTikTokQualityCeiling(
    { ...waSafe, width: 1080, height: 1920, bitRate: 3000000 }
  ), true)
  assert.equal(isTikTokQualityCeiling(
    { ...waSafe, width: 1080, height: 1920, bitRate: 500000 }
  ), false, 'bitrate kurus bukan plafon, provider lain layak diburu')
  assert.equal(isTikTokQualityCeiling(
    { ...waSafe, bitRate: 9000000 }
  ), false, '720p bukan plafon berapa pun bitrate-nya')
})

test('metadata provider: hanya berpotensi menang bila piksel lebih besar atau bitrate >1,5x', () => {
  const best1080 = { ...waSafe, width: 1080, height: 1920, bitRate: 3000000 }
  assert.equal(couldTikTokMetadataBeatSource(best1080,
    { width: 1440, height: 2560, bitRate: 2000000 }), true, 'resolusi di atas plafon')
  assert.equal(couldTikTokMetadataBeatSource(best1080,
    { width: 1080, height: 1920, bitRate: 5000000 }), true, 'bitrate >1,5x')
  assert.equal(couldTikTokMetadataBeatSource(best1080,
    { width: 1080, height: 1920, bitRate: 4000000 }), false, 'bitrate hanya sedikit lebih tinggi')
  assert.equal(couldTikTokMetadataBeatSource(best1080,
    { width: 720, height: 1280, bitRate: 9000000 }), false)
  assert.equal(couldTikTokMetadataBeatSource(best1080, {}), false, 'metadata kosong')
  assert.equal(couldTikTokMetadataBeatSource(null,
    { width: 720, height: 1280 }), true, 'belum ada hasil')
})

test('urutan kandidat: HD dulu, watermark terakhir, URL tidak valid dibuang', () => {
  const sorted = sortTikTokCandidates([
    { label: 'Watermark fallback', url: 'https://cdn.example/wm.mp4' },
    { label: 'Standard', url: 'https://cdn.example/std.mp4' },
    { label: 'HD', url: 'https://cdn.example/hd.mp4' },
    { label: 'rusak', url: 'bukan-url' }
  ])
  assert.deepEqual(sorted.map(c => c.label), ['HD', 'Standard', 'Watermark fallback'])
})

test('parseFrameRate membaca pecahan ffprobe', () => {
  assert.equal(parseFrameRate('30000/1001').toFixed(2), '29.97')
  assert.equal(parseFrameRate('30/1'), 30)
  assert.equal(parseFrameRate('0/0'), 0)
  assert.equal(parseFrameRate(''), 0)
})
