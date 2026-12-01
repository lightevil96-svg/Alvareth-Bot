import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  GEMINI_TTS_FALLBACK_MODEL,
  GEMINI_TTS_MODEL,
  VoError,
  buildInteractionPayload,
  buildVoGuide,
  buildVoSegments,
  clearVoApiKey,
  extractInteractionAudio,
  getVoApiKeyStatus,
  isValidGeminiApiKey,
  loadVoApiKey,
  mergeVoChunks,
  parseVoScript,
  saveVoApiKey,
  synthesizeVoScript,
  synthesizeVoSegment,
  __voTestOnly
} from '../lib/vo.js'

const { wrapPcmToWav, parseGeminiError } = __voTestOnly

function wavBase64(seconds = 0.1) {
  const pcm = Buffer.alloc(Math.round(seconds * 24000) * 2)
  return wrapPcmToWav(pcm).toString('base64')
}

function stubFetch(handler) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), apiKey: options.headers['x-goog-api-key'] })
    return handler(calls.length, options)
  }
  return { fetchImpl, calls }
}

function okResponse(audioBase64 = wavBase64()) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      steps: [{ type: 'model_output', content: [{ type: 'audio', data: audioBase64 }] }]
    })
  }
}

function errorResponse(status, message) {
  return {
    ok: false,
    status,
    text: async () => JSON.stringify({ error: { code: status, status: 'ERROR', message } })
  }
}

const FFMPEG_OK = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
})()

function runCommand(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    child.once('error', reject)
    child.once('close', code => (code === 0 ? resolve(stderr) : reject(new Error(command + ' gagal: ' + stderr.slice(-300)))))
  })
}

const SCRIPT = [
  'Setting Suara:',
  'Sangkara: Kore (narator, tenang)',
  'Dokter Niskala: Charon (tegas)',
  '',
  'RUN 1',
  'Speaker 1: Sangkara',
  'Style: tenang, pelan',
  'Text: Halo, ini ruang observasi.',
  'RUN 2',
  'Sangkara: Kalian dengar itu?',
  'Dokter Niskala: Itu hanya mesin EKG.'
].join('\n')

test('parser membaca setting suara, RUN, dan blok Speaker/Style/Text', () => {
  const parsed = parseVoScript(SCRIPT)
  assert.equal(parsed.voiceMap.Sangkara.voice, 'Kore')
  assert.equal(parsed.voiceMap.Sangkara.style, 'narator, tenang')
  assert.equal(parsed.voiceMap['Dokter Niskala'].voice, 'Charon')
  assert.equal(parsed.runs.length, 2)
  assert.equal(parsed.runs[0].turns[0].speaker, 'Sangkara')
  assert.equal(parsed.runs[0].turns[0].style, 'tenang, pelan')
  assert.equal(parsed.runs[0].turns[0].text, 'Halo, ini ruang observasi.')
  assert.equal(parsed.runs[1].turns[0].speaker, 'Sangkara')
  assert.equal(parsed.runs[1].turns[1].speaker, 'Dokter Niskala')
  assert.equal(parsed.runs[1].turns[1].voice, 'Charon')
})

test('parser memakai suara default yang logis bila setting tidak ada', () => {
  const parsed = parseVoScript('RUN 1\nSangkara: Halo.\nDokter Niskala: Ini EKG.\nPasien: Tolong aku.')
  assert.equal(parsed.runs[0].turns[0].voice, 'Kore')
  assert.equal(parsed.runs[0].turns[1].voice, 'Charon')
  assert.equal(parsed.runs[0].turns[2].voice, 'Aoede')
})

test('parser membaca naskah polos tanpa setting dan tanpa RUN', () => {
  const parsed = parseVoScript('Halo semuanya, ini narasi tanpa setting.')
  assert.equal(parsed.runs.length, 1)
  assert.equal(parsed.runs[0].label, 'RUN 1')
  assert.equal(parsed.runs[0].turns[0].speaker, 'Narator')
  assert.equal(parsed.runs[0].turns[0].voice, 'Kore')
})

test('parser memetakan Speaker 1 / Speaker 2 dari setting', () => {
  const parsed = parseVoScript([
    'Speaker 1: Sangkara (Kore)',
    'Speaker 2: Dokter Niskala (Charon)',
    '',
    'RUN 1',
    'Speaker 1: Satu.',
    'Speaker 2: Dua.'
  ].join('\n'))
  assert.equal(parsed.runs[0].turns[0].speaker, 'Sangkara')
  assert.equal(parsed.runs[0].turns[0].voice, 'Kore')
  assert.equal(parsed.runs[0].turns[1].speaker, 'Dokter Niskala')
  assert.equal(parsed.runs[0].turns[1].voice, 'Charon')
})

test('parser menolak naskah kosong dan naskah tanpa dialog', () => {
  assert.throws(() => parseVoScript('   '), error => error instanceof VoError && error.code === 'EMPTY_SCRIPT')
  assert.throws(() => parseVoScript('Setting Suara:\nSangkara: Kore\n'), error => error instanceof VoError && error.code === 'EMPTY_SCRIPT')
})

test('RUN 2 pembicara jadi 1 segmen multi, RUN 3+ pembicara dipecah per giliran', () => {
  const two = parseVoScript('RUN 1\nSangkara: Satu.\nDokter Niskala: Dua.')
  const segmentsTwo = buildVoSegments(two)
  assert.equal(segmentsTwo.length, 1)
  assert.equal(segmentsTwo[0].multi, true)
  assert.deepEqual(segmentsTwo[0].speakers, ['Sangkara', 'Dokter Niskala'])

  const three = parseVoScript('RUN 1\nSangkara: Satu.\nDokter Niskala: Dua.\nPasien: Tiga.')
  const segmentsThree = buildVoSegments(three)
  assert.equal(segmentsThree.length, 3)
  assert.ok(segmentsThree.every(segment => segment.multi === false))
})

test('payload single-speaker memakai Interactions API model 3.8 (bukan generateContent lama)', () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const payload = buildInteractionPayload(segment)
  assert.equal(payload.model, GEMINI_TTS_MODEL)
  assert.deepEqual(payload.response_format, { type: 'audio' })
  assert.deepEqual(payload.generation_config, { speech_config: [{ voice: 'Kore' }] })
  assert.equal(payload.input[0].type, 'user_input')
  assert.equal(payload.input[0].content[0].text, 'Halo.')
  assert.equal(payload.contents, undefined)
  assert.equal(payload.generationConfig, undefined)
})

test('payload multi-speaker memakai speech_config.speakers + speech_metadata per giliran', () => {
  const parsed = parseVoScript('RUN 1\nSangkara: Satu.\nDokter Niskala: Dua.')
  const [segment] = buildVoSegments(parsed)
  const payload = buildInteractionPayload(segment)
  assert.deepEqual(payload.generation_config.speech_config, {
    speakers: [
      { speaker: 'Sangkara', voice: 'Kore' },
      { speaker: 'Dokter Niskala', voice: 'Charon' }
    ]
  })
  assert.equal(payload.input[0].content[0].annotations[0].speaker, 'Sangkara')
  assert.equal(payload.input[0].content[1].annotations[0].speaker, 'Dokter Niskala')
})

test('extractInteractionAudio membaca steps audio WAV dan output_audio', () => {
  const fromSteps = extractInteractionAudio({
    steps: [{ content: [{ type: 'audio', data: wavBase64() }] }]
  })
  assert.equal(fromSteps.toString('ascii', 0, 4), 'RIFF')
  assert.equal(fromSteps.toString('ascii', 8, 12), 'WAVE')

  const fromOutput = extractInteractionAudio({ output_audio: { data: wavBase64() } })
  assert.equal(fromOutput.toString('ascii', 0, 4), 'RIFF')
})

test('extractInteractionAudio membungkus PCM mentah menjadi WAV dan menolak audio kosong', () => {
  const rawPcm = Buffer.alloc(4800).toString('base64')
  const wrapped = extractInteractionAudio({ candidates: [{ content: { parts: [{ inlineData: { data: rawPcm, mimeType: 'audio/l16' } }] } }] })
  assert.equal(wrapped.toString('ascii', 0, 4), 'RIFF')
  assert.throws(() => extractInteractionAudio({ steps: [] }), error => error instanceof VoError && error.code === 'EMPTY_AUDIO')
})

test('parseGeminiError memetakan 429, API key ditolak, dan 404 model', () => {
  const rate = parseGeminiError(429, { error: { message: 'Quota exceeded' } })
  assert.equal(rate.code, 'RATE_LIMITED')
  assert.equal(rate.retryable, true)
  assert.match(rate.userMessage, /429/)

  const key = parseGeminiError(400, { error: { message: 'API key not valid. Please pass a valid API key.' } })
  assert.equal(key.code, 'INVALID_API_KEY')

  const forbidden = parseGeminiError(403, { error: { message: 'Forbidden' } })
  assert.equal(forbidden.code, 'INVALID_API_KEY')

  const model = parseGeminiError(404, { error: { message: 'models/gemini-3.8-flash-tts is not found' } })
  assert.equal(model.code, 'MODEL_NOT_FOUND')
})

test('synthesizeVoSegment mengirim x-goog-api-key dan retry 429 sekali lalu berhasil', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const { fetchImpl, calls } = stubFetch(async (count) => {
    if (count === 1) return errorResponse(429, 'Quota exceeded')
    return okResponse()
  })
  const audio = await synthesizeVoSegment('AIzaTestKey1234567890', segment, {
    fetchImpl, sleepFn: async () => {}
  })
  assert.equal(calls.length, 2)
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
  assert.equal(calls[0].apiKey, 'AIzaTestKey1234567890')
  assert.equal(calls[0].body.model, GEMINI_TTS_MODEL)
})

test('synthesizeVoSegment tidak me-retry API key yang ditolak', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const { fetchImpl, calls } = stubFetch(async () => errorResponse(400, 'API key not valid. Please pass a valid API key.'))
  await assert.rejects(
    () => synthesizeVoSegment('AIzaBadKey1234567890', segment, { fetchImpl, sleepFn: async () => {} }),
    error => error instanceof VoError && error.code === 'INVALID_API_KEY'
  )
  assert.equal(calls.length, 1)
})

test('synthesizeVoSegment jatuh ke model lite bila model utama 404', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const { fetchImpl, calls } = stubFetch(async (count) => {
    if (count === 1) return errorResponse(404, 'models/gemini-3.8-flash-tts is not found')
    return okResponse()
  })
  const audio = await synthesizeVoSegment('AIzaTestKey1234567890', segment, {
    fetchImpl, sleepFn: async () => {}
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.model, GEMINI_TTS_FALLBACK_MODEL)
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
})

test('config API key: simpan, baca, status, hapus; format salah ditolak', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  process.env.ALVARETH_VO_CONFIG_PATH = path.join(directory, 'vo_config.json')
  t.after(() => { delete process.env.ALVARETH_VO_CONFIG_PATH })

  assert.equal(await loadVoApiKey(), '')
  assert.deepEqual(await getVoApiKeyStatus(), { configured: false, updatedAt: null })

  // Validasi key dibuat permisif (2026-12-01): key apa pun bentuknya
  // diterima — hanya kosong dan >1000 karakter yang ditolak. Format
  // lama (AIza) dan baru (AQ) sama-sama lolos, begitu juga karakter
  // di luar [A-Za-z0-9_-] seperti + / = .
  await assert.rejects(() => saveVoApiKey(''), /kosong/)
  await assert.rejects(() => saveVoApiKey('   '), /kosong/)
  await assert.rejects(() => saveVoApiKey('x'.repeat(1001)), /terlalu panjang/)
  assert.equal(isValidGeminiApiKey(''), false)
  assert.equal(isValidGeminiApiKey('x'.repeat(1001)), false)
  assert.equal(isValidGeminiApiKey('AQTestKey1234567890abcdef'), true)
  assert.equal(isValidGeminiApiKey('AIzaTestKey1234567890'), true)
  assert.equal(isValidGeminiApiKey('AQ key dengan spasi'), true)
  assert.equal(isValidGeminiApiKey('AQxx+yy/zz==..__--'), true)
  assert.equal(isValidGeminiApiKey('pendek'), true)

  const savedAq = await saveVoApiKey('AQTestKey1234567890abcdef')
  assert.equal(savedAq.saved, true)
  assert.equal(await loadVoApiKey(), 'AQTestKey1234567890abcdef')

  // Key dengan karakter khusus tetap tersimpan utuh.
  await saveVoApiKey('AQxx+yy/zz==..__--')
  assert.equal(await loadVoApiKey(), 'AQxx+yy/zz==..__--')

  const saved = await saveVoApiKey('AIzaTestKey1234567890')
  assert.equal(saved.saved, true)
  assert.equal(await loadVoApiKey(), 'AIzaTestKey1234567890')
  const status = await getVoApiKeyStatus()
  assert.equal(status.configured, true)
  assert.ok(Number.isFinite(status.updatedAt))
  const info = await stat(path.join(directory, 'vo_config.json'))
  assert.equal(info.mode & 0o777, 0o600)
  const raw = await readFile(path.join(directory, 'vo_config.json'), 'utf8')
  assert.match(raw, /AIzaTestKey1234567890/)

  await clearVoApiKey()
  assert.equal(await loadVoApiKey(), '')
})

test('synthesizeVoScript end-to-end (stub Gemini) menghasilkan narasi.wav', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-job-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { fetchImpl, calls } = stubFetch(async () => okResponse(wavBase64(0.2)))
  const result = await synthesizeVoScript({
    apiKey: 'AIzaTestKey1234567890',
    scriptText: SCRIPT,
    directory,
    fetchImpl,
    sleepFn: async () => {}
  })
  // RUN 1 = 1 segmen, RUN 2 = 2 pembicara = 1 segmen multi.
  assert.equal(result.runCount, 2)
  assert.equal(result.segmentCount, 2)
  assert.equal(result.turnCount, 3)
  assert.equal(calls.length, 2)
  const output = await readFile(result.outputPath)
  assert.equal(output.toString('ascii', 0, 4), 'RIFF')
  assert.ok(result.outputBytes > 100)
  const part1 = await stat(path.join(directory, 'part-001.wav'))
  assert.ok(part1.size > 100)
})

test('mergeVoChunks menyisipkan hening 0,4 detik antar potongan', { skip: !FFMPEG_OK }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-merge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const chunk1 = path.join(directory, 'chunk-1.wav')
  const chunk2 = path.join(directory, 'chunk-2.wav')
  await runCommand('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'pcm_s16le', '-ar', '24000', '-ac', '1', chunk1], directory)
  await runCommand('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.3', '-c:a', 'pcm_s16le', '-ar', '24000', '-ac', '1', chunk2], directory)

  const outputPath = path.join(directory, 'narasi.wav')
  const merged = await mergeVoChunks({ directory, chunkPaths: [chunk1, chunk2], outputPath })
  assert.ok(merged.bytes > 1000)
  const probe = await runCommand('ffprobe', ['-hide_banner', '-i', outputPath], directory).catch(() => '')
  const probeText = await runCommand('ffmpeg', ['-hide_banner', '-i', outputPath], directory).catch(error => String(error?.message || ''))
  const durationText = probe + probeText
  const match = durationText.match(/Duration: 00:00:(\d+\.\d+)/)
  assert.ok(match, 'durasi tidak terbaca dari ffprobe/ffmpeg: ' + durationText.slice(-300))
  const seconds = Number(match[1])
  // 0,3 + 0,4 hening + 0,3 = 1,0 detik (toleransi 0,05).
  assert.ok(Math.abs(seconds - 1.0) < 0.05, 'durasi ' + seconds + ' detik, diharapkan ~1,0 detik')
  await writeFile(path.join(directory, 'marker.txt'), 'ok')
})

test('panduan .vo memuat format, setkey, dan daftar suara', () => {
  const guide = buildVoGuide('.')
  assert.match(guide, /Setting Suara/)
  assert.match(guide, /RUN 1/)
  assert.match(guide, /\.vo setkey/)
  assert.match(guide, /Kore/)
  assert.match(guide, /Charon/)
})
