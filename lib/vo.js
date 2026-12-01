// Voiceover multi-karakter (.vo) — Gemini TTS via Google AI Studio + FFmpeg.
//
// API yang dipakai (dicek ke https://ai.google.dev/gemini-api/docs/speech-generation,
// 2026-12-01): Interactions API, BUKAN generateContent lama.
//   POST https://generativelanguage.googleapis.com/v1beta/interactions
//   header x-goog-api-key: <key>
//   model utama: gemini-3.8-flash-tts (fallback: gemini-3.8-flash-lite-tts,
//   skema payload sama persis). Model TTS 2.5-preview lama sudah tidak
//   dipakai lagi, jadi jangan kembalikan payload generateContent /
//   speechConfig / multiSpeakerVoiceConfig — bentuk itu sudah kedaluwarsa
//   untuk model 3.8.
//
//   Single speaker:
//     input: [{ type: 'user_input',
//               content: [{ type: 'text', text,
//                           annotations: [{ type: 'speech_metadata', style }] }] }]
//     response_format: { type: 'audio' }
//     generation_config: { speech_config: [{ voice: 'Kore' }] }
//   Multi-speaker (maks 2 speaker per request):
//     content: satu item per giliran bicara, annotations:
//       { type: 'speech_metadata', speaker: '<nama tokoh>', style }
//     generation_config: { speech_config:
//       { speakers: [{ speaker: '<nama tokoh>', voice: 'Puck' }] } }
//   Respons unary: WAV lengkap (RIFF header, 24 kHz, mono, PCM 16-bit) —
//   base64 ada di steps[].content[] (type 'audio', field data). Bytes hasil
//   decode bisa langsung ditulis sebagai .wav; bila yang datang headerless
//   PCM, fungsi di sini membungkusnya dengan header WAV sendiri.
//
// Tidak ada dependency npm baru: fetch global Node 18+ dan ffmpeg sistem
// (sudah dipakai bot di lib/tts-edge.js dkk.). API key TIDAK PERNAH ditulis
// ke log/pesan — hanya status "sudah/belum diatur" yang ditampilkan.

import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

export const GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts'
export const GEMINI_TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts'
export const GEMINI_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions'
export const GEMINI_TTS_SAMPLE_RATE = 24000
export const VO_SILENCE_BETWEEN_RUNS_SECONDS = 0.4
export const VO_REQUEST_DELAY_MS = 4000
export const VO_MAX_SCRIPT_CHARS = 100_000
export const VO_MAX_RUNS = 50
export const VO_MAX_SEGMENTS = 100
export const VO_MAX_TURN_CHARS = 4000
export const VO_REQUEST_TIMEOUT_MS = 120_000

// 30 suara prebuilt resmi Gemini 3.8 TTS (ai.google.dev, "Prebuilt voices").
// Nama di luar daftar ini tetap diteruskan apa adanya ke API — Extended
// Voice Library punya ratusan suara lain — jadi parser tidak menolaknya;
// API-lah yang akan menolak bila namanya memang tidak dikenal.
export const GEMINI_PREBUILT_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba',
  'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat'
]
const VOICE_BY_LOWER = new Map(
  GEMINI_PREBUILT_VOICES.map(name => [name.toLowerCase(), name])
)

// Rotasi default bila naskah tidak memetakan suara untuk tokohnya. Urutan
// pertama (Kore) dipakai narator/tokoh pertama, dst. — deterministik, jadi
// naskah yang sama selalu menghasilkan pemetaan yang sama.
const DEFAULT_VOICE_ROTATION = [
  'Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Zephyr', 'Leda', 'Callirrhoe'
]

export class VoError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'VoError'
    this.code = code
    this.status = options.status ?? null
    this.retryable = options.retryable ?? false
    // Pesan yang aman ditampilkan ke WhatsApp (tanpa API key / detail internal).
    this.userMessage = options.userMessage || message
  }
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Penyimpanan API key: ./data/vo_config.json (spesifikasi fitur .vo).
// Folder dibuat otomatis, file ditulis atomik (tmp + rename) dengan mode
// 0600, folder 0700. ALVARETH_VO_CONFIG_PATH hanya override untuk tes.
// ---------------------------------------------------------------------------

export function getVoConfigPath() {
  const override = String(process.env.ALVARETH_VO_CONFIG_PATH || '').trim()
  if (override) return path.resolve(override)
  return path.join(REPO_ROOT, 'data', 'vo_config.json')
}

export function getVoTempRoot() {
  const override = String(process.env.ALVARETH_VO_TMPDIR || '').trim()
  if (override) return path.resolve(override)
  return path.join(REPO_ROOT, 'temp')
}

export function isValidGeminiApiKey(value) {
  // API key adalah kredensial opaque — Google sudah mengganti prefix
  // (AIza -> AQ) dan bisa menggantinya lagi, juga format/charset-nya.
  // Satu-satunya validator yang benar adalah API itu sendiri (key yang
  // tidak sah ditolak saat generate -> INVALID_API_KEY). Di sini hanya
  // tolak yang kosong dan yang tidak wajar panjangnya.
  const key = String(value || '').trim()
  return key.length >= 1 && key.length <= 1000
}

async function readStoredKey() {
  try {
    const filePath = getVoConfigPath()
    const info = await stat(filePath)
    if (!info.isFile()) return null
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    const key = String(parsed?.apiKey || '').trim()
    if (!isValidGeminiApiKey(key)) return null
    return { apiKey: key, updatedAt: Number(parsed?.updatedAt) || null }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[VO] File konfigurasi tidak dapat dibaca:', error?.code || 'read-error')
    }
    return null
  }
}

export async function loadVoApiKey() {
  const stored = await readStoredKey()
  return stored?.apiKey || ''
}

export async function getVoApiKeyStatus() {
  const stored = await readStoredKey()
  return stored?.apiKey
    ? { configured: true, updatedAt: stored.updatedAt }
    : { configured: false, updatedAt: null }
}

export async function saveVoApiKey(value) {
  const apiKey = String(value || '').trim()
  if (!isValidGeminiApiKey(apiKey)) {
    const empty = !apiKey
    throw new VoError(
      'INVALID_API_KEY_FORMAT',
      empty ? 'API key kosong.' : 'API key terlalu panjang.',
      { userMessage: empty
        ? 'API key tidak boleh kosong. Salin API key Google AI Studio lalu coba lagi.'
        : 'API key terlalu panjang (maks 1000 karakter). Pastikan kamu menyalin API key Google AI Studio secara utuh.' }
    )
  }
  const filePath = getVoConfigPath()
  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await stat(directory).catch(() => null)
  if (!info?.isDirectory()) throw new VoError('CONFIG_ERROR', 'Folder konfigurasi tidak valid.')
  const temporaryPath = path.join(directory, '.vo_config-' + randomUUID() + '.tmp')
  await writeFile(temporaryPath, JSON.stringify({ version: 1, apiKey, updatedAt: Date.now() }) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    await rename(temporaryPath, filePath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
  return { saved: true, filePath }
}

export async function clearVoApiKey() {
  try {
    await rm(getVoConfigPath(), { force: true })
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Parser naskah
//
// Bentuk yang dikenali (semua opsional kecuali dialognya sendiri):
//
//   Setting Suara:
//   Sangkara: Kore (narator, tenang)
//   Dokter Niskala: Charon (tegas)
//   Pasien: Aoede (bisikan)
//
//   RUN 1
//   Speaker 1: Sangkara
//   Style: tenang, pelan
//   Text: Halo, ini ruang observasi.
//
//   RUN 2
//   Sangkara: Kalian dengar itu?
//   Dokter Niskala: Itu hanya mesin EKG.
//
// Juga dikenali: "Block 1", "Bagian 1", "Speaker 2: ...", "Dialog: ...",
// "Gaya: ...", "Sangkara (Kore): ...", "Sangkara (tenang): ...", baris
// "(berbisik)" sebagai penanda gaya, dan dialog polos tanpa label
// pembicara (dianggap lanjutan giliran sebelumnya / narasi).
// ---------------------------------------------------------------------------

const RUN_HEADER_RE = /^(?:RUN|BLOCK|BLOK|BAGIAN|ADEGAN|SCENE)\s*#?\s*(\d+)\b\s*(?:[:.\-–—]\s*(.+))?$/i
const SETTING_HEADER_RE = /^(?:SETTING\s+SUARA|PENGATURAN\s+SUARA|SETTING\s+VOICE|SUARA|VOICES?|SETTING)\s*:?\s*$/i
const STYLE_LINE_RE = /^(?:Style|Gaya)\s*:\s*(.+)$/i
const TEXT_LINE_RE = /^(?:Text|Dialog|Teks|Ucapan)\s*:\s*(.+)$/i
const SPEAKER_DECL_RE = /^(?:Speaker\s*\d+|Speaker|Pembicara)\s*:\s*(.+)$/i
const PAREN_STYLE_RE = /^\(([^)]+)\)$/
const NAME_RE = /^[A-ZÀ-Ý][\w'’.\-]*(?:\s+(?:[A-ZÀ-Ý][\w'’.\-]*|di|dan|ke|dari|yang))*$/
const VOICE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/
const IGNORED_LABELS = new Set([
  'setting suara', 'pengaturan suara', 'setting', 'suara', 'voice', 'voices',
  'run', 'block', 'blok', 'bagian', 'adegan', 'scene', 'style', 'gaya',
  'text', 'dialog', 'teks', 'ucapan', 'catatan', 'judul', 'speaker', 'pembicara'
])

function normalizeVoiceName(token) {
  const raw = String(token || '').trim()
  if (!raw) return ''
  if (/^voice_/.test(raw) || /^voicekey_/.test(raw)) return raw
  return VOICE_BY_LOWER.get(raw.toLowerCase()) || raw
}

function isVoiceToken(token) {
  const raw = String(token || '').trim()
  if (/^voice_/.test(raw) || /^voicekey_/.test(raw)) return true
  return VOICE_BY_LOWER.has(raw.toLowerCase())
}

// "Kore (narator, tenang)" / "Charon - tegas" / "Aoede" -> { voice, style }
function parseVoiceSpec(spec) {
  const raw = String(spec || '').trim()
  if (!raw) return null
  const paren = raw.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*\(([^)]*)\)\s*(?:[-–—:,]\s*(.+))?$/)
  if (paren) {
    return {
      voice: normalizeVoiceName(paren[1]),
      style: [paren[2], paren[3]].filter(Boolean).join(', ').trim()
    }
  }
  const dash = raw.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*[-–—:,]\s*(.+)$/)
  if (dash && isVoiceToken(dash[1])) {
    return { voice: normalizeVoiceName(dash[1]), style: dash[2].trim() }
  }
  const single = raw.match(/^([A-Za-z][A-Za-z0-9_-]*)$/)
  if (single) return { voice: normalizeVoiceName(single[1]), style: '' }
  return null
}

// "Sangkara: Kore (narator)" / "Speaker 1: Sangkara (Kore)" /
// "Dokter Niskala = Charon" -> { name, voice, style } atau null.
function parseVoiceMappingLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed || SETTING_HEADER_RE.test(trimmed)) return null

  // "Nama (Suara)" tanpa pemisah.
  const bareParen = trimmed.match(/^(.+?)\s*\(\s*([A-Za-z][A-Za-z0-9_-]*)\s*\)\s*(?:[-–—:,]\s*(.+))?$/)
  if (bareParen && isVoiceToken(bareParen[2]) && NAME_RE.test(bareParen[1].trim())) {
    return {
      name: bareParen[1].trim(),
      voice: normalizeVoiceName(bareParen[2]),
      style: (bareParen[3] || '').trim()
    }
  }

  const sep = trimmed.match(/^(.+?)\s*[:=]\s*(.+)$/)
  if (!sep) return null
  const namePart = sep[1].trim()
  const specPart = sep[2].trim()
  if (!namePart || !specPart || IGNORED_LABELS.has(namePart.toLowerCase())) return null

  // "Speaker 1: Sangkara (Kore)" / "Speaker 1: Sangkara — Kore"
  if (/^speaker\s*\d+$/i.test(namePart)) {
    const inner = specPart.match(/^(.+?)\s*[-–—:,]\s*([A-Za-z][A-Za-z0-9_-]*)\s*(?:\(([^)]*)\))?\s*$/)
    if (inner && isVoiceToken(inner[2]) && NAME_RE.test(inner[1].trim())) {
      return { name: inner[1].trim(), voice: normalizeVoiceName(inner[2]), style: (inner[3] || '').trim(), slot: namePart }
    }
    const innerParen = specPart.match(/^(.+?)\s*\(\s*([A-Za-z][A-Za-z0-9_-]*)\s*\)\s*$/)
    if (innerParen && isVoiceToken(innerParen[2])) {
      return { name: innerParen[1].trim(), voice: normalizeVoiceName(innerParen[2]), style: '', slot: namePart }
    }
    if (NAME_RE.test(specPart)) return { name: specPart, voice: '', style: '', slot: namePart }
    return null
  }

  if (!NAME_RE.test(namePart)) return null
  const spec = parseVoiceSpec(specPart)
  if (!spec) return null
  return { name: namePart, voice: spec.voice, style: spec.style }
}

function defaultVoiceFor(name, style, orderIndex) {
  const haystack = ((name || '') + ' ' + (style || '')).toLowerCase()
  if (/\b(dokter|doctor|doktor)\b/.test(haystack)) return 'Charon'
  if (/\b(narator|narrator|narasi)\b/.test(haystack)) return 'Kore'
  if (/\b(pasien|patient)\b/.test(haystack)) return 'Aoede'
  if (/\b(anak|bocah|kid|child)\b/.test(haystack)) return 'Leda'
  if (/\b(ibu|mama|mother|nenek)\b/.test(haystack)) return 'Sulafat'
  if (/\b(bapak|ayah|father|kakek)\b/.test(haystack)) return 'Gacrux'
  if (/\b(bisik|whisper)\b/.test(haystack)) return 'Aoede'
  return DEFAULT_VOICE_ROTATION[orderIndex % DEFAULT_VOICE_ROTATION.length]
}

function stripOuterQuotes(text) {
  const trimmed = String(text || '').trim()
  const match = trimmed.match(/^["“”'](.+?)["“”']$/s)
  return match ? match[1].trim() : trimmed
}

// "Sangkara (Kore): Halo" / "Sangkara (tenang): Halo" -> { speaker, voice, style, text }
function parseDialogLine(line) {
  const match = String(line || '').trim().match(/^(.+?)\s*:\s*(.+)$/s)
  if (!match) return null
  const namePart = match[1].trim()
  const text = stripOuterQuotes(match[2])
  if (!text || IGNORED_LABELS.has(namePart.toLowerCase())) return null
  if (namePart.length > 40) return null

  const paren = namePart.match(/^(.+?)\s*\(\s*([^)]+)\s*\)$/)
  if (paren && NAME_RE.test(paren[1].trim())) {
    const inner = paren[2].trim()
    if (isVoiceToken(inner)) {
      return { speaker: paren[1].trim(), voice: normalizeVoiceName(inner), style: '', text }
    }
    return { speaker: paren[1].trim(), voice: '', style: inner, text }
  }
  if (!NAME_RE.test(namePart)) return null
  return { speaker: namePart, voice: '', style: '', text }
}

function splitLongText(text, maxChars) {
  const clean = String(text || '').trim()
  if (Array.from(clean).length <= maxChars) return [clean]
  const sentences = clean.split(/(?<=[.!?…])\s+/)
  const chunks = []
  let current = ''
  for (const sentence of sentences) {
    const candidate = current ? current + ' ' + sentence : sentence
    if (Array.from(candidate).length > maxChars && current) {
      chunks.push(current.trim())
      current = sentence
    } else {
      current = candidate
    }
  }
  if (current.trim()) chunks.push(current.trim())
  // Satu kalimat raksasa tanpa titik: potong per kata agar tidak lolos.
  const hardSplit = []
  for (const chunk of chunks) {
    if (Array.from(chunk).length <= maxChars) { hardSplit.push(chunk); continue }
    const words = chunk.split(/\s+/)
    let part = ''
    for (const word of words) {
      const candidate = part ? part + ' ' + word : word
      if (Array.from(candidate).length > maxChars && part) { hardSplit.push(part); part = word } else part = candidate
    }
    if (part) hardSplit.push(part)
  }
  return hardSplit.filter(Boolean)
}

export function parseVoScript(rawText) {
  const input = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!input.trim()) {
    throw new VoError('EMPTY_SCRIPT', 'Naskah masih kosong.', {
      userMessage: 'Naskah masih kosong. Kirim setting suara + naskah dialognya, lalu ketik .vo lagi.'
    })
  }
  if (Array.from(input).length > VO_MAX_SCRIPT_CHARS) {
    throw new VoError('SCRIPT_TOO_LONG', 'Naskah terlalu panjang.', {
      userMessage: 'Naskah terlalu panjang (maks ' + VO_MAX_SCRIPT_CHARS.toLocaleString('id-ID') + ' karakter). Potong menjadi beberapa bagian, lalu proses satu per satu.'
    })
  }

  // Buang pagar code fence bila naskah ditempel di dalam blok kode.
  const lines = input.split('\n').filter(line => !/^\s*```/.test(line))

  // Area setting = blok awal yang berurutan: header setting / baris
  // pemetaan suara / baris kosong saja. Berhenti di baris pertama yang
  // bukan pemetaan (dialog, header RUN, dsb.) — naskah tanpa RUN dan
  // tanpa setting tetap terbaca sebagai satu RUN berisi dialog langsung.
  let firstRunIndex = 0
  while (firstRunIndex < lines.length) {
    const trimmed = lines[firstRunIndex].trim()
    if (!trimmed) { firstRunIndex++; continue }
    if (SETTING_HEADER_RE.test(trimmed)) { firstRunIndex++; continue }
    if (parseVoiceMappingLine(lines[firstRunIndex])) { firstRunIndex++; continue }
    break
  }

  const voiceMap = new Map() // kunci: nama lower-case -> { name, voice, style }
  const slotMap = new Map() // 'speaker 1' -> nama tokoh
  const warnings = []
  for (let i = 0; i < firstRunIndex; i++) {
    const mapping = parseVoiceMappingLine(lines[i])
    if (!mapping) continue
    if (mapping.slot) slotMap.set(mapping.slot.toLowerCase(), mapping.name)
    if (mapping.voice) {
      voiceMap.set(mapping.name.toLowerCase(), { name: mapping.name, voice: mapping.voice, style: mapping.style || '' })
    } else if (!voiceMap.has(mapping.name.toLowerCase())) {
      voiceMap.set(mapping.name.toLowerCase(), { name: mapping.name, voice: '', style: mapping.style || '' })
    }
  }

  const runs = []
  let currentRun = { label: 'RUN 1', turns: [] }
  runs.push(currentRun)
  let currentSpeaker = ''
  let currentVoiceHint = ''
  let pendingStyle = ''
  let speakerOrder = []

  function resolveSpeaker(rawName) {
    let name = String(rawName || '').trim() || 'Narator'
    const slotName = slotMap.get(name.toLowerCase())
    if (slotName) name = slotName
    return name
  }

  function pushTurn(speaker, voiceHint, style, text) {
    const cleanText = stripOuterQuotes(String(text || '').trim())
    if (!cleanText) return
    const resolved = resolveSpeaker(speaker)
    const key = resolved.toLowerCase()
    if (!speakerOrder.includes(key)) speakerOrder.push(key)
    const mapped = voiceMap.get(key)
    const voice = voiceHint || mapped?.voice || ''
    const finalStyle = (style || mapped?.style || '').trim()
    // Gabung dengan giliran sebelumnya bila pembicara & gaya sama dan
    // teksnya pecah baris (dialog multi-baris tanpa label ulang).
    const last = currentRun.turns[currentRun.turns.length - 1]
    if (last && last.speaker === resolved && last.style === finalStyle && !last.closed) {
      last.text += ' ' + cleanText
      return
    }
    currentRun.turns.push({ speaker: resolved, voice, style: finalStyle, text: cleanText, closed: false })
  }

  function closeLastTurn() {
    const last = currentRun.turns[currentRun.turns.length - 1]
    if (last) last.closed = true
  }

  for (let i = firstRunIndex; i < lines.length; i++) {
    const rawLine = lines[i]
    const line = String(rawLine || '').trim()
    if (!line) continue
    if (/^\s*```/.test(rawLine)) continue

    const runMatch = line.match(RUN_HEADER_RE)
    if (runMatch) {
      if (currentRun.turns.length) {
        currentRun = { label: 'RUN ' + runMatch[1] + (runMatch[2] ? ' — ' + runMatch[2].trim() : ''), turns: [] }
        runs.push(currentRun)
      } else {
        currentRun.label = 'RUN ' + runMatch[1] + (runMatch[2] ? ' — ' + runMatch[2].trim() : '')
      }
      currentSpeaker = ''
      currentVoiceHint = ''
      pendingStyle = ''
      continue
    }
    if (SETTING_HEADER_RE.test(line)) continue

    const parenStyle = line.match(PAREN_STYLE_RE)
    if (parenStyle && parenStyle[1].trim()) { pendingStyle = parenStyle[1].trim(); continue }

    const styleMatch = line.match(STYLE_LINE_RE)
    if (styleMatch) { pendingStyle = styleMatch[1].trim(); continue }

    const textMatch = line.match(TEXT_LINE_RE)
    if (textMatch) {
      pushTurn(currentSpeaker || 'Narator', currentVoiceHint, pendingStyle, textMatch[1])
      pendingStyle = ''
      continue
    }

    const declMatch = line.match(SPEAKER_DECL_RE)
    if (declMatch) {
      const rhs = declMatch[1].trim()
      // "Speaker 1: Sangkara" (deklarasi) vs "Speaker 1: Satu." (dialog).
      // Deklarasi hanya bila rhs mirip nama tokoh: tanpa tanda akhir
      // kalimat, plus salah satu dari: ada spesifikasi suara, nama sudah
      // dikenal dari setting, nama multi-kata, atau baris berikut adalah
      // Style/Text/Speaker/RUN. Selain itu perlakukan sebagai dialog.
      const parenName = rhs.match(/^(.+?)\s*\(/)
      const baseName = parenName ? parenName[1].trim() : rhs
      const rhsIsNameLike = NAME_RE.test(baseName) && !/[.!?…]$/.test(rhs) && !/[.!?…]\s/.test(rhs)
      const hasVoiceSpec = /\(\s*[A-Za-z][A-Za-z0-9_-]*\s*\)/.test(rhs) ||
        /\s[-–—]\s*[A-Za-z][A-Za-z0-9_-]*\s*(?:\(.*\))?$/.test(rhs)
      const knownName = voiceMap.has(rhs.toLowerCase())
      const multiWordName = rhsIsNameLike && rhs.trim().split(/\s+/).length >= 2
      let nextLine = ''
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim()) { nextLine = lines[j].trim(); break }
      }
      const nextIsStructured = Boolean(nextLine) &&
        (STYLE_LINE_RE.test(nextLine) || TEXT_LINE_RE.test(nextLine) ||
          SPEAKER_DECL_RE.test(nextLine) || RUN_HEADER_RE.test(nextLine))
      if (rhsIsNameLike && (hasVoiceSpec || knownName || multiWordName || nextIsStructured)) {
        const mapping = parseVoiceMappingLine(line)
        if (mapping) {
          currentSpeaker = mapping.name
          currentVoiceHint = mapping.voice || ''
          if (mapping.voice) {
            voiceMap.set(mapping.name.toLowerCase(), { name: mapping.name, voice: mapping.voice, style: mapping.style || '' })
            if (!speakerOrder.includes(mapping.name.toLowerCase())) speakerOrder.push(mapping.name.toLowerCase())
          }
          pendingStyle = mapping.style || pendingStyle
        } else {
          currentSpeaker = rhs
          currentVoiceHint = ''
        }
        continue
      }
      // Jatuh ke bawah: diperlakukan sebagai dialog "Speaker 1: <teks>".
      const slotName = slotMap.get(declMatch[0].split(':')[0].trim().toLowerCase())
      pushTurn(slotName || declMatch[0].split(':')[0].trim(), '', pendingStyle, rhs)
      pendingStyle = ''
      continue
    }

    const dialog = parseDialogLine(line.replace(/^>\s*/, ''))
    if (dialog) {
      closeLastTurn()
      pushTurn(dialog.speaker, dialog.voice, dialog.style || pendingStyle, dialog.text)
      currentSpeaker = dialog.speaker
      currentVoiceHint = dialog.voice
      pendingStyle = ''
      continue
    }

    // Baris polos: lanjutan giliran terakhir, atau narasi bila belum ada.
    pushTurn(currentSpeaker || 'Narator', currentVoiceHint, pendingStyle, line.replace(/^>\s*/, ''))
    pendingStyle = ''
  }

  // Bersihkan flag internal, isi suara default, pecah giliran yang terlalu panjang.
  const cleanedRuns = []
  for (const run of runs) {
    if (!run.turns.length) continue
    const turns = []
    for (const turn of run.turns) {
      const key = turn.speaker.toLowerCase()
      const orderIndex = speakerOrder.indexOf(key)
      const voice = turn.voice || voiceMap.get(key)?.voice ||
        defaultVoiceFor(turn.speaker, turn.style, orderIndex === -1 ? speakerOrder.length : orderIndex)
      if (!turn.voice && !voiceMap.get(key)?.voice) {
        warnings.push('Suara ' + turn.speaker + ' tidak diatur — dipakai ' + voice + ' otomatis.')
      }
      for (const piece of splitLongText(turn.text, VO_MAX_TURN_CHARS)) {
        turns.push({ speaker: turn.speaker, voice, style: turn.style || '', text: piece })
      }
    }
    cleanedRuns.push({ label: run.label, turns })
  }

  if (!cleanedRuns.length || !cleanedRuns.some(run => run.turns.length)) {
    throw new VoError('EMPTY_SCRIPT', 'Tidak ada dialog yang terbaca dari naskah.', {
      userMessage: 'Format naskah tidak terbaca — tidak ada dialog yang ditemukan. Contoh format:\n\nRUN 1\nSangkara: Halo, ini ruang observasi.\nDokter Niskala: Itu hanya mesin EKG.'
    })
  }
  if (cleanedRuns.length > VO_MAX_RUNS) {
    throw new VoError('TOO_MANY_RUNS', 'Terlalu banyak RUN.', {
      userMessage: 'Terlalu banyak bagian RUN (maks ' + VO_MAX_RUNS + '). Bagi naskah menjadi beberapa proses.'
    })
  }

  const voiceMapOut = {}
  for (const entry of voiceMap.values()) {
    if (entry.voice) voiceMapOut[entry.name] = { voice: entry.voice, style: entry.style || '' }
  }
  return { voiceMap: voiceMapOut, runs: cleanedRuns, warnings }
}

// Satu RUN jadi satu request API bila berisi 1–2 pembicara (batas
// multi-speaker Gemini). RUN dengan >2 pembicara dipecah per giliran
// (masing-masing single-speaker) supaya tetap jalan.
export function buildVoSegments(parsed) {
  const segments = []
  parsed.runs.forEach((run, runIndex) => {
    const speakers = []
    for (const turn of run.turns) {
      if (!speakers.includes(turn.speaker)) speakers.push(turn.speaker)
    }
    if (speakers.length <= 2) {
      segments.push({
        runIndex, runLabel: run.label, multi: speakers.length === 2,
        speakers, turns: run.turns
      })
    } else {
      for (const turn of run.turns) {
        segments.push({
          runIndex, runLabel: run.label, multi: false,
          speakers: [turn.speaker], turns: [turn]
        })
      }
    }
  })
  if (segments.length > VO_MAX_SEGMENTS) {
    throw new VoError('TOO_MANY_SEGMENTS', 'Terlalu banyak bagian suara.', {
      userMessage: 'Naskah menghasilkan ' + segments.length + ' bagian suara (maks ' + VO_MAX_SEGMENTS + '). Bagi naskah menjadi beberapa proses.'
    })
  }
  return segments
}

export function buildInteractionPayload(segment, model = GEMINI_TTS_MODEL) {
  const content = segment.turns.map(turn => {
    const annotations = [{ type: 'speech_metadata' }]
    if (segment.multi) annotations[0].speaker = turn.speaker
    if (turn.style) annotations[0].style = turn.style
    if (!annotations[0].speaker && !annotations[0].style) delete annotations[0].style
    const item = { type: 'text', text: turn.text }
    if (annotations[0].speaker || annotations[0].style) item.annotations = annotations
    return item
  })
  const speechConfig = segment.multi
    ? { speakers: segment.speakers.map(name => {
      const turn = segment.turns.find(item => item.speaker === name)
      return { speaker: name, voice: turn?.voice || 'Kore' }
    }) }
    : [{ voice: segment.turns[0]?.voice || 'Kore' }]
  return {
    model,
    input: [{ type: 'user_input', content }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: speechConfig }
  }
}

export function buildVoGuide(prefix = '.') {
  return [
    '🎙️ *VOICEOVER GEMINI (.vo)*',
    '',
    'Ubah naskah dialog multi-karakter menjadi satu file narasi.wav.',
    '',
    '*Format:*',
    'Setting Suara:',
    'Sangkara: Kore (narator, tenang)',
    'Dokter Niskala: Charon (tegas)',
    '',
    'RUN 1',
    'Sangkara: Halo, ini ruang observasi.',
    'Dokter Niskala: Itu hanya mesin EKG.',
    '',
    '*Cara pakai:*',
    `• ${prefix}vo <naskah> — tulis langsung di pesan yang sama`,
    `• Reply pesan teks berisi naskah, ketik ${prefix}vo`,
    `• Reply file .txt berisi naskah, ketik ${prefix}vo`,
    '',
    '*Perintah lain:*',
    `• ${prefix}vo setkey <API_KEY> — simpan/ganti API key Google AI Studio`,
    `• ${prefix}vo delkey — hapus API key tersimpan`,
    `• ${prefix}vo suara — daftar suara resmi`,
    '',
    'Suara resmi antara lain: Puck, Charon, Kore, Fenrir, Aoede, Zephyr,',
    'Leda, Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba,',
    'Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam,',
    'Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix,',
    'Sadachbia, Sadaltager, Sulafat, Orus.',
    'Tanpa setting suara, bot memilih suara otomatis per tokoh.'
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Klien Gemini TTS (Interactions API, fetch langsung — tanpa @google/genai)
// ---------------------------------------------------------------------------

function parseGeminiError(status, payload) {
  const rawMessage = String(payload?.error?.message || payload?.message || '').trim()
  const lower = rawMessage.toLowerCase()
  if (status === 429) {
    return new VoError('RATE_LIMITED', 'Gemini rate limit (429).', {
      status, retryable: true,
      userMessage: 'Kuota/batas permintaan Gemini habis (429). Tunggu beberapa menit lalu coba lagi — antrean dihentikan supaya tidak menghabiskan kuota.'
    })
  }
  if (status === 400 && /api key not valid|api_key_invalid|api key invalid/i.test(rawMessage)) {
    return new VoError('INVALID_API_KEY', 'API key ditolak.', {
      status,
      userMessage: 'API key Google AI Studio ditolak. Periksa key-nya lalu ganti dengan .vo setkey <API_KEY> yang baru.'
    })
  }
  if (status === 401 || status === 403) {
    return new VoError('INVALID_API_KEY', 'API key ditolak (' + status + ').', {
      status,
      userMessage: 'API key Google AI Studio ditolak (' + status + '). Periksa key-nya lalu ganti dengan .vo setkey <API_KEY> yang baru.'
    })
  }
  if (status === 404) {
    return new VoError('MODEL_NOT_FOUND', 'Model TTS tidak ditemukan (404).', {
      status,
      userMessage: 'Model TTS Gemini tidak ditemukan (404). Coba lagi nanti — mungkin nama model berubah di sisi Google.'
    })
  }
  if (status >= 500) {
    return new VoError('GEMINI_SERVER_ERROR', 'Gemini error ' + status + '.', {
      status, retryable: true,
      userMessage: 'Server Gemini sedang bermasalah (' + status + '). Coba lagi beberapa saat lagi.'
    })
  }
  return new VoError('GEMINI_API_ERROR', 'Gemini error ' + (status || '') + ': ' + (rawMessage || 'tanpa pesan').slice(0, 300), {
    status,
    userMessage: 'Gemini menolak permintaan' + (status ? ' (' + status + ')' : '') +
      (rawMessage ? ': ' + rawMessage.slice(0, 200) : '.') + ' Periksa naskah dan API key, lalu coba lagi.'
  })
}

function decodeBase64Audio(data, label) {
  if (typeof data !== 'string' || !data.trim()) return null
  const clean = data.trim().replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null
  const buffer = Buffer.from(clean, 'base64')
  if (!buffer.length) return null
  return buffer
}

function wrapPcmToWav(pcm, sampleRate = GEMINI_TTS_SAMPLE_RATE) {
  const dataSize = pcm.length
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, pcm])
}

function isWavBuffer(buffer) {
  return buffer.length >= 44 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WAVE'
}

export function extractInteractionAudio(json) {
  const parts = []
  const collect = (data) => {
    const buffer = decodeBase64Audio(data)
    if (buffer) parts.push(buffer)
  }
  // Bentuk SDK: output_audio.data
  if (json?.output_audio?.data) collect(json.output_audio.data)
  // Bentuk REST Interactions API: steps[].content[] type audio.
  if (Array.isArray(json?.steps)) {
    for (const step of json.steps) {
      const content = step?.content
      if (!Array.isArray(content)) continue
      for (const item of content) {
        if (item?.type === 'audio' && item?.data) collect(item.data)
        if (item?.inlineData?.data) collect(item.inlineData.data)
        if (item?.inline_data?.data) collect(item.inline_data.data)
      }
    }
  }
  // Bentuk legacy generateContent (jaga-jaga bila API mengembalikannya).
  const candidates = json?.candidates
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      const subParts = candidate?.content?.parts
      if (!Array.isArray(subParts)) continue
      for (const part of subParts) {
        if (part?.inlineData?.data) collect(part.inlineData.data)
        if (part?.inline_data?.data) collect(part.inline_data.data)
      }
    }
  }
  if (!parts.length) {
    throw new VoError('EMPTY_AUDIO', 'Gemini tidak mengembalikan audio.', {
      userMessage: 'Gemini tidak mengembalikan audio untuk bagian ini. Coba lagi — bila terus gagal, periksa kuota API key.'
    })
  }
  // Gabung: blok pertama apa adanya; blok WAV berikutnya dibuang
  // header RIFF-nya supaya tidak ada header di tengah file.
  const chunks = []
  parts.forEach((buffer, index) => {
    if (index > 0 && isWavBuffer(buffer)) chunks.push(buffer.subarray(44))
    else chunks.push(buffer)
  })
  let audio = Buffer.concat(chunks)
  if (!isWavBuffer(audio)) {
    // Headerless PCM 16-bit mono 24 kHz -> bungkus WAV sendiri.
    if (audio.length < 2 || audio.length % 2 !== 0) {
      throw new VoError('EMPTY_AUDIO', 'Audio Gemini tidak dikenali.', {
        userMessage: 'Audio yang dikembalikan Gemini tidak dikenali. Coba lagi.'
      })
    }
    audio = wrapPcmToWav(audio)
  }
  if (audio.length < 100) {
    throw new VoError('EMPTY_AUDIO', 'Audio Gemini kosong.', {
      userMessage: 'Gemini mengembalikan audio kosong untuk bagian ini. Coba lagi.'
    })
  }
  return audio
}

export async function synthesizeVoSegment(apiKey, segment, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new VoError('FETCH_UNAVAILABLE', 'fetch tidak tersedia di runtime ini.')
  }
  const sleepFn = options.sleepFn || sleep
  const timeoutMs = options.timeoutMs || VO_REQUEST_TIMEOUT_MS
  const models = [GEMINI_TTS_MODEL, GEMINI_TTS_FALLBACK_MODEL]
  let lastError = null

  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    const model = models[modelIndex]
    const payload = buildInteractionPayload(segment, model)
    // Retry internal maks 2x (total 3 percobaan) hanya untuk 429 / 5xx.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetchImpl(GEMINI_INTERACTIONS_URL, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        })
        const bodyText = await response.text()
        let json = null
        try { json = bodyText ? JSON.parse(bodyText) : null } catch {}
        if (!response.ok) {
          const error = parseGeminiError(response.status, json || bodyText)
          // Model utama tidak ada -> coba model fallback sekali, tanpa
          // menghabiskan retry 429 untuk model yang salah.
          if (error.code === 'MODEL_NOT_FOUND' && modelIndex === 0) {
            lastError = error
            break
          }
          if (error.retryable && attempt < 3) {
            lastError = error
            await sleepFn(attempt === 1 ? 5000 : 10000)
            continue
          }
          throw error
        }
        return extractInteractionAudio(json)
      } catch (error) {
        if (error instanceof VoError) throw error
        if (error?.name === 'AbortError') {
          throw new VoError('GEMINI_TIMEOUT', 'Gemini timeout.', {
            userMessage: 'Gemini tidak merespons dalam ' + Math.round(timeoutMs / 1000) + ' detik. Coba lagi — antrean dihentikan.'
          })
        }
        // Error jaringan: retry maks 2x, lalu berhenti dengan 1 pesan error.
        if (attempt < 3) {
          lastError = error
          await sleepFn(attempt === 1 ? 5000 : 10000)
          continue
        }
        throw new VoError('GEMINI_NETWORK_ERROR', 'Gagal menghubungi Gemini: ' + (error?.message || error), {
          userMessage: 'Gagal menghubungi Gemini (' + (error?.message || 'jaringan').slice(0, 120) + '). Periksa koneksi panel, lalu coba lagi.'
        })
      } finally {
        clearTimeout(timer)
      }
    }
    // Model utama gagal karena MODEL_NOT_FOUND -> lanjut ke fallback.
    if (lastError?.code === 'MODEL_NOT_FOUND' && modelIndex === 0) continue
    if (lastError) throw lastError
  }
  throw lastError || new VoError('GEMINI_API_ERROR', 'Gemini gagal tanpa detail.')
}

// ---------------------------------------------------------------------------
// FFmpeg: gabung potongan + jeda hening 0,4 detik antar-RUN -> narasi.wav
// (mono, PCM 16-bit, 24 kHz). Silence dibuat sebagai bytes WAV di Node,
// bukan lewat lavfi, supaya tidak ada panggilan ffmpeg tambahan.
// ---------------------------------------------------------------------------

export function buildSilenceWav(seconds = VO_SILENCE_BETWEEN_RUNS_SECONDS, sampleRate = GEMINI_TTS_SAMPLE_RATE) {
  const samples = Math.max(1, Math.round(seconds * sampleRate))
  return wrapPcmToWav(Buffer.alloc(samples * 2), sampleRate)
}

function runFfmpeg(args, cwd) {
  return new Promise((resolve, reject) => {
    let stderr = ''
    let child
    try {
      child = spawn('ffmpeg', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(new VoError('FFMPEG_ERROR', 'Tidak dapat menjalankan ffmpeg: ' + error.message, {
        userMessage: 'FFmpeg tidak dapat dijalankan di panel ini. Minta admin panel memasang ffmpeg, lalu coba lagi.'
      }))
      return
    }
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-2000) })
    child.once('error', error => {
      reject(new VoError('FFMPEG_ERROR', 'ffmpeg tidak tersedia: ' + error.message, {
        userMessage: 'FFmpeg tidak tersedia di panel ini (' + error.message.slice(0, 120) + ').'
      }))
    })
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else {
        reject(new VoError('FFMPEG_ERROR', 'ffmpeg gagal (kode ' + code + ')' + (stderr.trim() ? ': ' + stderr.trim().slice(-500) : ''), {
          userMessage: 'FFmpeg gagal menggabungkan audio (kode ' + code + '). ' + (stderr.trim() ? stderr.trim().slice(-200) : 'Coba lagi.')
        }))
      }
    })
  })
}

export async function mergeVoChunks({ directory, chunkPaths, outputPath, silenceSeconds = VO_SILENCE_BETWEEN_RUNS_SECONDS }) {
  if (!Array.isArray(chunkPaths) || !chunkPaths.length) {
    throw new VoError('EMPTY_AUDIO', 'Tidak ada potongan audio untuk digabung.')
  }
  await mkdir(directory, { recursive: true })
  if (chunkPaths.length === 1) {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', chunkPaths[0],
      '-map', '0:a:0', '-vn',
      '-c:a', 'pcm_s16le', '-ar', String(GEMINI_TTS_SAMPLE_RATE), '-ac', '1',
      outputPath
    ], directory)
  } else {
    const silencePath = path.join(directory, 'silence.wav')
    await writeFile(silencePath, buildSilenceWav(silenceSeconds))
    const inputs = []
    chunkPaths.forEach((chunkPath, index) => {
      inputs.push(chunkPath)
      if (index < chunkPaths.length - 1) inputs.push(silencePath)
    })
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
    for (const input of inputs) args.push('-i', input)
    const filter = inputs.map((_, index) => '[' + index + ':a]').join('') +
      'concat=n=' + inputs.length + ':v=0:a=1[a]'
    args.push(
      '-filter_complex', filter,
      '-map', '[a]', '-c:a', 'pcm_s16le',
      '-ar', String(GEMINI_TTS_SAMPLE_RATE), '-ac', '1',
      outputPath
    )
    await runFfmpeg(args, directory)
  }
  const info = await stat(outputPath).catch(() => null)
  if (!info?.isFile() || info.size < 100) {
    throw new VoError('FFMPEG_ERROR', 'Penggabungan menghasilkan file kosong.', {
      userMessage: 'FFmpeg menghasilkan file kosong saat menggabungkan audio. Coba lagi.'
    })
  }
  return { outputPath, bytes: info.size }
}

// Orkestrasi penuh: parse -> request berurutan per segmen (jeda aman
// antar-request) -> gabung ffmpeg -> narasi.wav. Folder kerja dibuat oleh
// pemanggil dan DIBERSIHKAN oleh pemanggil (finally), baik sukses maupun
// gagal, supaya /temp panel tidak menumpuk.
export async function synthesizeVoScript({ apiKey, scriptText, directory, fetchImpl, sleepFn, requestDelayMs = VO_REQUEST_DELAY_MS, onSegment }) {
  if (!isValidGeminiApiKey(apiKey)) {
    throw new VoError('INVALID_API_KEY', 'API key belum diatur/tidak valid.', {
      userMessage: 'API key Google AI Studio belum diatur. Ketik .vo lalu balas pesan bot dengan API key, atau .vo setkey <API_KEY>.'
    })
  }
  const parsed = parseVoScript(scriptText)
  const segments = buildVoSegments(parsed)
  await mkdir(directory, { recursive: true })
  const chunkPaths = []
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]
    const audio = await synthesizeVoSegment(apiKey, segment, { fetchImpl, sleepFn })
    const chunkPath = path.join(directory, 'part-' + String(index + 1).padStart(3, '0') + '.wav')
    await writeFile(chunkPath, audio)
    chunkPaths.push(chunkPath)
    if (typeof onSegment === 'function') {
      try { await onSegment(index + 1, segments.length, segment) } catch {}
    }
    if (index < segments.length - 1) await (sleepFn || sleep)(requestDelayMs)
  }
  const outputPath = path.join(directory, 'narasi.wav')
  const merged = await mergeVoChunks({ directory, chunkPaths, outputPath })
  const turnCount = parsed.runs.reduce((total, run) => total + run.turns.length, 0)
  return {
    outputPath,
    outputBytes: merged.bytes,
    runCount: parsed.runs.length,
    segmentCount: segments.length,
    turnCount,
    warnings: parsed.warnings
  }
}

export { REPO_ROOT }
export const __voTestOnly = { parseVoiceMappingLine, parseDialogLine, splitLongText, wrapPcmToWav, isWavBuffer, parseGeminiError }
