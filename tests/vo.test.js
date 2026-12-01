import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  GEMINI_TTS_FALLBACK_MODEL,
  GEMINI_TTS_MODEL,
  VO_MAX_ATTEMPTS_PER_RUN,
  VO_RATE_LIMIT_DEFAULT_WAIT_MS,
  VoError,
  buildInteractionPayload,
  buildVoGuide,
  buildVoSegments,
  cleanOldVoTempDirs,
  clearVoApiKey,
  clearVoLastJob,
  computeVoScriptHash,
  countValidVoCheckpointRuns,
  extractInteractionAudio,
  getVoApiKeyStatus,
  getVoCheckpointDir,
  getVoRunFilePath,
  isValidGeminiApiKey,
  isValidVoCheckpointFile,
  loadVoApiKey,
  loadVoLastJob,
  mergeVoChunks,
  parseVoRateLimitInfo,
  parseVoScript,
  saveVoApiKey,
  saveVoLastJob,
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

function errorResponse(status, message, extra = {}) {
  const body = { error: { code: status, status: 'ERROR', message } }
  if (extra.details) body.error.details = extra.details
  return {
    ok: false,
    status,
    headers: extra.headers || undefined,
    text: async () => JSON.stringify(body)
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
  const run1 = await stat(path.join(directory, 'run_01.wav'))
  assert.ok(run1.size > 100)
  const run2 = await stat(path.join(directory, 'run_02.wav'))
  assert.ok(run2.size > 100)
  assert.equal(result.skippedRunCount, 0)
  assert.equal(result.resumedFromCheckpoint, false)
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
  assert.match(guide, /\.vo lanjut/)
  assert.match(guide, /Kore/)
  assert.match(guide, /Charon/)
})

// ---------------------------------------------------------------------------
// Auto-wait 429 + checkpoint/resume (2026-12-01)
// ---------------------------------------------------------------------------

test('parseVoRateLimitInfo membedakan kuota harian dan per-menit + retryDelay', () => {
  const perDay = parseVoRateLimitInfo({ error: { message: 'Quota exceeded for metric GenerateRequestsPerDay', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_requests_per_day' }] }] } })
  assert.equal(perDay.quotaKind, 'perDay')
  assert.equal(perDay.retryAfterMs, VO_RATE_LIMIT_DEFAULT_WAIT_MS)

  const perMinute = parseVoRateLimitInfo({ error: { message: 'Quota exceeded for metric GenerateRequestsPerMinute', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '45s' }] } })
  assert.equal(perMinute.quotaKind, 'perMinute')
  assert.equal(perMinute.retryAfterMs, 50000)

  const header = parseVoRateLimitInfo({ error: { message: 'Resource exhausted' } }, { 'retry-after': '30' })
  assert.equal(header.retryAfterMs, 35000)

  const plain = parseVoRateLimitInfo({ error: { message: 'Quota exceeded' } })
  assert.equal(plain.quotaKind, 'perMinute')
  assert.equal(plain.retryAfterMs, VO_RATE_LIMIT_DEFAULT_WAIT_MS)

  const fractional = parseVoRateLimitInfo({ error: { details: [{ retryDelay: '60.5s' }] } })
  assert.equal(fractional.retryAfterMs, 65500)
})

test('parseGeminiError 429 kuota harian berhenti seketika (tidak retryable)', () => {
  const error = parseGeminiError(429, { error: { message: 'Quota exceeded for metric GenerateRequestsPerDay' } })
  assert.equal(error.code, 'DAILY_QUOTA_EXHAUSTED')
  assert.equal(error.retryable, false)
  assert.match(error.userMessage, /harian/)
})

test('synthesizeVoSegment auto-wait 429 per-menit: retryDelay + 5 dtk lalu berhasil', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const waits = []
  const notified = []
  const { fetchImpl, calls } = stubFetch(async (count) => {
    if (count === 1) {
      return errorResponse(429, 'Quota exceeded for metric GenerateRequestsPerMinute', {
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '20s' }]
      })
    }
    return okResponse()
  })
  const audio = await synthesizeVoSegment('AQTestKey1234567890abcdef', segment, {
    fetchImpl,
    sleepFn: async (ms) => { waits.push(ms) },
    onRateLimitWait: async (info) => { notified.push(info) }
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(waits, [25000])
  assert.equal(notified.length, 1)
  assert.equal(notified[0].waitMs, 25000)
  assert.equal(notified[0].attempt, 1)
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
})

test('synthesizeVoSegment 429 kuota harian: langsung berhenti tanpa retry', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const waits = []
  const { fetchImpl, calls } = stubFetch(async () => errorResponse(429, 'Quota exceeded for metric GenerateRequestsPerDay'))
  await assert.rejects(
    () => synthesizeVoSegment('AQTestKey1234567890abcdef', segment, { fetchImpl, sleepFn: async (ms) => { waits.push(ms) } }),
    error => error instanceof VoError && error.code === 'DAILY_QUOTA_EXHAUSTED'
  )
  assert.equal(calls.length, 1)
  assert.deepEqual(waits, [])
})

test('synthesizeVoSegment 429 terus-menerus: maks 10 percobaan lalu berhenti', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const waits = []
  const notified = []
  const { fetchImpl, calls } = stubFetch(async () => errorResponse(429, 'Quota exceeded'))
  await assert.rejects(
    () => synthesizeVoSegment('AQTestKey1234567890abcdef', segment, {
      fetchImpl,
      sleepFn: async (ms) => { waits.push(ms) },
      onRateLimitWait: async (info) => { notified.push(info) }
    }),
    error => error instanceof VoError && error.code === 'RATE_LIMITED'
  )
  assert.equal(calls.length, VO_MAX_ATTEMPTS_PER_RUN)
  assert.equal(waits.length, VO_MAX_ATTEMPTS_PER_RUN - 1)
  assert.ok(waits.every(ms => ms === VO_RATE_LIMIT_DEFAULT_WAIT_MS))
  assert.equal(notified.length, VO_MAX_ATTEMPTS_PER_RUN - 1)
})

test('synthesizeVoSegment memakai header Retry-After bila tidak ada retryDelay', async () => {
  const parsed = parseVoScript('Sangkara: Halo.')
  const [segment] = buildVoSegments(parsed)
  const waits = []
  const { fetchImpl, calls } = stubFetch(async (count) => {
    if (count === 1) {
      return errorResponse(429, 'Resource exhausted', { headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '30' : null) } })
    }
    return okResponse()
  })
  await synthesizeVoSegment('AQTestKey1234567890abcdef', segment, { fetchImpl, sleepFn: async (ms) => { waits.push(ms) } })
  assert.equal(calls.length, 2)
  assert.deepEqual(waits, [35000])
})

test('computeVoScriptHash deterministik dan berbeda untuk naskah berbeda', () => {
  const a = computeVoScriptHash(SCRIPT)
  assert.equal(a, computeVoScriptHash(SCRIPT))
  assert.match(a, /^[0-9a-f]{16}$/)
  assert.notEqual(a, computeVoScriptHash(SCRIPT + 'x'))
  assert.equal(getVoCheckpointDir(SCRIPT).endsWith('vo_' + a), true)
})

test('synthesizeVoScript melewati RUN yang sudah ada di checkpoint', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-resume-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // Seed run_01.wav valid (>1 KB, RIFF) — RUN 1 tidak boleh di-generate ulang.
  const seed = Buffer.from(wavBase64(0.2), 'base64')
  assert.ok(seed.length > 1024)
  await writeFile(path.join(directory, 'run_01.wav'), seed)
  const { fetchImpl, calls } = stubFetch(async () => okResponse(wavBase64(0.2)))
  const result = await synthesizeVoScript({
    apiKey: 'AQTestKey1234567890abcdef',
    scriptText: SCRIPT,
    directory,
    fetchImpl,
    sleepFn: async () => {}
  })
  assert.equal(result.runCount, 2)
  assert.equal(result.skippedRunCount, 1)
  assert.equal(result.resumedFromCheckpoint, true)
  assert.equal(calls.length, 1) // hanya RUN 2
  assert.deepEqual(await readFile(path.join(directory, 'run_01.wav')), seed)
  assert.ok((await stat(path.join(directory, 'run_02.wav'))).size > 1024)
  assert.ok((await stat(result.outputPath)).size > 100)
  assert.equal(await isValidVoCheckpointFile(getVoRunFilePath(directory, 0)), true)
  assert.equal(await countValidVoCheckpointRuns(directory, 2), 2)
})

test('synthesizeVoScript mengabaikan checkpoint rusak dan generate ulang', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-badckpt-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path.join(directory, 'run_01.wav'), Buffer.alloc(100)) // <1 KB
  const { fetchImpl, calls } = stubFetch(async () => okResponse(wavBase64(0.2)))
  const result = await synthesizeVoScript({
    apiKey: 'AQTestKey1234567890abcdef',
    scriptText: SCRIPT,
    directory,
    fetchImpl,
    sleepFn: async () => {}
  })
  assert.equal(result.skippedRunCount, 0)
  assert.equal(calls.length, 2)
  assert.ok((await stat(path.join(directory, 'run_01.wav'))).size > 1024)
  assert.equal(await isValidVoCheckpointFile(getVoRunFilePath(directory, 0)), true)
})

test('synthesizeVoScript memberi notifikasi auto-wait 429 hanya sekali per job', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-notify-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const notified = []
  const waits = []
  const attempts = { run1: 0, run2: 0 }
  const { fetchImpl, calls } = stubFetch(async (_count, options) => {
    const text = JSON.stringify(options.body)
    if (text.includes('Halo')) {
      attempts.run1++
      if (attempts.run1 <= 2) return errorResponse(429, 'Quota exceeded')
      return okResponse(wavBase64(0.2))
    }
    attempts.run2++
    if (attempts.run2 <= 1) return errorResponse(429, 'Quota exceeded')
    return okResponse(wavBase64(0.2))
  })
  const result = await synthesizeVoScript({
    apiKey: 'AQTestKey1234567890abcdef',
    scriptText: SCRIPT,
    directory,
    fetchImpl,
    sleepFn: async (ms) => { waits.push(ms) },
    onRateLimitWait: async (info) => { notified.push(info) }
  })
  assert.equal(result.runCount, 2)
  assert.equal(notified.length, 1)
  assert.equal(notified[0].runIndex, 0)
  assert.equal(notified[0].totalRuns, 2)
  assert.equal(notified[0].waitMs, VO_RATE_LIMIT_DEFAULT_WAIT_MS)
  // 3x tunggu 429 (2x RUN 1 + 1x RUN 2) + 1x jeda antar-request 6 dtk.
  assert.equal(waits.filter(ms => ms === VO_RATE_LIMIT_DEFAULT_WAIT_MS).length, 3)
  assert.equal(waits.filter(ms => ms === 6000).length, 1)
  assert.equal(calls.length, 5)
})

test('metadata job terakhir: simpan, baca, hapus (vo_last_job.json)', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-lastjob-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  process.env.ALVARETH_VO_LAST_JOB_PATH = path.join(directory, 'vo_last_job.json')
  t.after(() => { delete process.env.ALVARETH_VO_LAST_JOB_PATH })

  assert.equal(await loadVoLastJob(), null)
  const saved = await saveVoLastJob({
    scriptHash: computeVoScriptHash(SCRIPT),
    directory: path.join(directory, 'vo_abc'),
    totalRuns: 2,
    chatId: '628123@s.whatsapp.net',
    scriptText: SCRIPT
  })
  assert.equal(saved.totalRuns, 2)
  assert.equal(saved.chatId, '628123@s.whatsapp.net')
  const loaded = await loadVoLastJob()
  assert.equal(loaded.scriptText, SCRIPT)
  assert.equal(loaded.directory, path.join(directory, 'vo_abc'))
  assert.ok(Number.isFinite(loaded.updatedAt))
  const info = await stat(path.join(directory, 'vo_last_job.json'))
  assert.equal(info.mode & 0o777, 0o600)
  await clearVoLastJob()
  assert.equal(await loadVoLastJob(), null)
})

test('cleanOldVoTempDirs menghapus folder temp .vo lebih tua dari 24 jam saja', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'alvareth-vo-clean-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const oldDir = path.join(root, 'vo_' + 'a'.repeat(16))
  const freshDir = path.join(root, 'vo_' + 'b'.repeat(16))
  const otherDir = path.join(root, 'bukan-vo')
  await mkdir(oldDir, { recursive: true })
  await mkdir(freshDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })
  await writeFile(path.join(oldDir, 'run_01.wav'), Buffer.alloc(10))
  const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000)
  await utimes(oldDir, oldTime, oldTime)
  const removed = await cleanOldVoTempDirs(root)
  assert.deepEqual(removed, ['vo_' + 'a'.repeat(16)])
  assert.equal(await stat(oldDir).then(() => true, () => false), false)
  assert.equal(await stat(freshDir).then(() => true, () => false), true)
  assert.equal(await stat(otherDir).then(() => true, () => false), true)
})
