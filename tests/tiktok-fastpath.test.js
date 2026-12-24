import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideTikTokOutput,
  shouldAcceptTikTokCandidate,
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

test('kandidat pertama >=720p WA-aman langsung diterima', () => {
  assert.equal(shouldAcceptTikTokCandidate(waSafe, { hasMoreCandidates: true }), true)
  assert.equal(shouldAcceptTikTokCandidate(
    { ...waSafe, width: 1080, height: 1920 },
    { hasMoreCandidates: true }
  ), true)
})

test('kandidat <720p tidak langsung diterima bila masih ada kandidat lain', () => {
  assert.equal(shouldAcceptTikTokCandidate(
    { ...waSafe, width: 576, height: 1024 },
    { hasMoreCandidates: true }
  ), false)
})

test('kandidat >=720p tapi wajib transcode memberi kesempatan kandidat berikutnya', () => {
  assert.equal(shouldAcceptTikTokCandidate(
    { ...waSafe, codec: 'hevc' },
    { hasMoreCandidates: true }
  ), false)
  assert.equal(shouldAcceptTikTokCandidate(
    { ...waSafe, codec: 'hevc' },
    { hasMoreCandidates: false }
  ), true)
})

test('target kualitas eksplisit diterima bila sisi pendek memenuhi', () => {
  assert.equal(shouldAcceptTikTokCandidate(waSafe, { targetResolution: 480 }), true)
  assert.equal(shouldAcceptTikTokCandidate(
    { ...waSafe, width: 360, height: 640 },
    { targetResolution: 480 }
  ), false)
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
