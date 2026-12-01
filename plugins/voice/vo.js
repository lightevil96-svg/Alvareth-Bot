// .vo — voiceover multi-karakter via Gemini TTS (Google AI Studio) + FFmpeg.
//
// Alur:
//   .vo <naskah> | reply teks + .vo | reply file .txt + .vo
//     -> 1 pesan status -> narasi.wav (dokumen) atau 1 pesan error.
//   .vo setkey <API_KEY> / .vo delkey — khusus owner.
//   Bila key belum ada, bot membalas 1 pesan instruksi; owner membalas
//   pesan itu dengan API key-nya (handler.all di bawah) atau memakai
//   .vo setkey. Key disimpan di ./data/vo_config.json (lib/vo.js).
//
// Disiplin pesan (spesifikasi fitur): maks 1 pesan status di awal dan
// 1 pesan akhir (hasil/error). Tidak ada pesan di dalam loop generate;
// kegagalan di tengah antrean menghentikan semuanya dan hanya mengirim
// 1 pesan error. Lock per chat+pengirim mencegah .vo ganda bersamaan.

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  buildVoGuide,
  buildVoSegments,
  clearVoApiKey,
  getVoApiKeyStatus,
  getVoTempRoot,
  isValidGeminiApiKey,
  loadVoApiKey,
  parseVoScript,
  saveVoApiKey,
  synthesizeVoScript,
  VoError
} from '../../lib/vo.js'
import {
  downloadQuotedMedia,
  getMediaInfoFromMessageContent,
  getQuotedMediaInfo,
  getQuotedStanzaId
} from '../../lib/simple.js'
import { wasBotSentMessage } from '../../lib/auto-download.js'

const KEY_PROMPT_TTL_MS = 10 * 60 * 1000
const MAX_TXT_BYTES = 1024 * 1024

// State sementara menunggu API key — disimpan di global supaya tetap ada
// walau handler dimuat ulang (pola yang sama dengan .asisten/.analisis).
const keyPrompts = global.__alvarethVoKeyPrompts ||
  (global.__alvarethVoKeyPrompts = new Map())
const activeJobs = global.__alvarethVoJobs ||
  (global.__alvarethVoJobs = new Map())

const KEY_PROMPT_TEXT = [
  '🔑 *API KEY GOOGLE AI STUDIO BELUM DIATUR*',
  '',
  'Balas pesan ini dengan API key Google AI Studio kamu (biasanya diawali AIza atau AQ...),',
  'atau ketik:',
  '.vo setkey <API_KEY>',
  '',
  'API key disimpan di server bot dan tidak ditampilkan ke siapa pun.',
  'Sesi ini berlaku 10 menit. Setelah tersimpan, hapus pesan yang berisi',
  'API key dari riwayat WhatsApp, lalu kirim ulang naskahnya dengan .vo.'
].join('\n')

const VOICE_TRAITS = {
  Zephyr: 'Bright', Puck: 'Upbeat', Charon: 'Informative', Kore: 'Firm',
  Fenrir: 'Excitable', Leda: 'Youthful', Orus: 'Firm', Aoede: 'Breezy',
  Callirrhoe: 'Easy-going', Autonoe: 'Bright', Enceladus: 'Breathy',
  Iapetus: 'Clear', Umbriel: 'Easy-going', Algieba: 'Smooth',
  Despina: 'Smooth', Erinome: 'Clear', Algenib: 'Gravelly',
  Rasalgethi: 'Informative', Laomedeia: 'Upbeat', Achernar: 'Soft',
  Alnilam: 'Firm', Schedar: 'Even', Gacrux: 'Mature',
  Pulcherrima: 'Forward', Achird: 'Friendly', Zubenelgenubi: 'Casual',
  Vindemiatrix: 'Gentle', Sadachbia: 'Lively', Sadaltager: 'Knowledgeable',
  Sulafat: 'Warm'
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / (1024 * 1024)).toFixed(1) + ' MB'
}

function promptKey(m) {
  return String(m?.chat || '')
}

function jobKey(m) {
  return String(m?.chat || '') + ':' + String(m?.sender || '')
}

function isOwnerContext(context) {
  return context?.isROwner === true || context?.isOwner === true
}

function isPlainTextMessage(m) {
  const type = String(m?.mtype || '')
  if (type) return type === 'conversation' || type === 'extendedTextMessage'
  return typeof m?.text === 'string'
}

function isReplyToKeyPrompt(m, prompt) {
  if (!prompt) return false
  const stanzaId = String(getQuotedStanzaId(m) || m?.quoted?.id || '')
  if (prompt.triggerMessageId && stanzaId && stanzaId === prompt.triggerMessageId) return true
  const quotedText = String(m?.quoted?.text || '')
  if (quotedText.startsWith('🔑 *API KEY GOOGLE AI STUDIO')) return true
  return false
}

async function downloadOwnTxtDocument(m, conn) {
  let info = null
  try {
    info = getMediaInfoFromMessageContent(m?.rawMessage || m?.message || m)
  } catch {}
  if (!info || info.type !== 'documentMessage') return null
  const fileName = String(info.media?.fileName || info.media?.file_name || '')
  const mime = String(info.mime || info.media?.mimetype || '')
  if (!/\.txt$/i.test(fileName) && mime !== 'text/plain' && !mime.startsWith('text/')) return null
  let buffer = null
  if (typeof conn?.downloadM === 'function') {
    try {
      const result = await conn.downloadM(info.media, 'document')
      if (result?.length) buffer = Buffer.from(result)
    } catch {}
  }
  if (!buffer && typeof m?.download === 'function') {
    try {
      const result = await m.download()
      if (result?.length) buffer = Buffer.from(result)
    } catch {}
  }
  if (!buffer?.length) {
    throw new VoError('TXT_DOWNLOAD_FAILED', 'File .txt gagal diunduh.', {
      userMessage: 'File .txt gagal diunduh dari WhatsApp. Coba kirim ulang file-nya, lalu reply dengan .vo.'
    })
  }
  if (buffer.length > MAX_TXT_BYTES) {
    throw new VoError('TXT_TOO_LARGE', 'File .txt terlalu besar.', {
      userMessage: 'File .txt terlalu besar (maks 1 MB). Bagi naskah menjadi beberapa file.'
    })
  }
  return buffer.toString('utf8')
}

// Ambil naskah: (1) teks reply, (2) dokumen .txt yang di-reply,
// (3) dokumen .txt yang dikirim bersama caption .vo.
async function getQuotedScript(m, conn) {
  let mediaInfo = null
  try { mediaInfo = getQuotedMediaInfo(m) } catch {}
  if (mediaInfo?.type === 'documentMessage') {
    const fileName = String(mediaInfo.media?.fileName || mediaInfo.media?.file_name || '')
    const mime = String(mediaInfo.mime || mediaInfo.media?.mimetype || '')
    if (/\.txt$/i.test(fileName) || mime === 'text/plain' || mime.startsWith('text/')) {
      const buffer = await downloadQuotedMedia(m, conn)
      if (!buffer?.length) {
        throw new VoError('TXT_DOWNLOAD_FAILED', 'File .txt gagal diunduh.', {
          userMessage: 'File .txt gagal diunduh dari WhatsApp. Coba kirim ulang file-nya, lalu reply dengan .vo.'
        })
      }
      if (buffer.length > MAX_TXT_BYTES) {
        throw new VoError('TXT_TOO_LARGE', 'File .txt terlalu besar.', {
          userMessage: 'File .txt terlalu besar (maks 1 MB). Bagi naskah menjadi beberapa file.'
        })
      }
      return buffer.toString('utf8')
    }
  }
  const quotedText = String(m?.quoted?.text || '').trim()
  if (quotedText) return quotedText
  return downloadOwnTxtDocument(m, conn)
}

async function makeWorkDir() {
  const root = getVoTempRoot()
  await mkdir(root, { recursive: true })
  let directory = path.join(root, 'vo_' + Date.now())
  let suffix = 0
  while (existsSync(directory)) {
    suffix++
    directory = path.join(root, 'vo_' + Date.now() + '-' + suffix)
  }
  await mkdir(directory, { recursive: true })
  return directory
}

const handler = async (m, { conn, text, usedPrefix = '.', isOwner, isROwner }) => {
  const raw = String(text || '').trim()
  const [first = '', ...rest] = raw.split(/\s+/)
  const sub = first.toLowerCase()

  // --- Sub-command: manajemen API key (khusus owner) ---------------------
  if (sub === 'setkey') {
    if (!isOwner && !isROwner) return m.reply('🔑 Pengaturan API key .vo hanya untuk owner.')
    const candidate = rest.join('').trim()
    if (!candidate) return m.reply('Contoh: ' + usedPrefix + 'vo setkey <API_KEY>')
    try {
      await saveVoApiKey(candidate)
      keyPrompts.delete(promptKey(m))
      return m.reply('✅ API key Google AI Studio berhasil disimpan dan siap digunakan dengan ' + usedPrefix + 'vo.\nHapus pesan yang berisi API key dari riwayat WhatsApp.')
    } catch (error) {
      return m.reply('❌ ' + (error instanceof VoError ? error.userMessage : 'Gagal menyimpan API key.'))
    }
  }
  if (sub === 'delkey' || sub === 'hapuskey' || sub === 'deletekey') {
    if (!isOwner && !isROwner) return m.reply('🔑 Pengaturan API key .vo hanya untuk owner.')
    await clearVoApiKey()
    keyPrompts.delete(promptKey(m))
    return m.reply('🗑️ API key .vo dihapus. Ketik ' + usedPrefix + 'vo untuk mengatur key baru.')
  }
  if (sub === 'status') {
    const status = await getVoApiKeyStatus().catch(() => ({ configured: false }))
    return m.reply('🎙️ *STATUS .vo*\n\nAPI key Google AI Studio: ' + (status.configured ? '✅ sudah diatur' : '❌ belum diatur') +
      (status.updatedAt ? '\nTerakhir diubah: ' + new Date(status.updatedAt).toLocaleString('id-ID') : '') +
      '\nModel TTS: gemini-3.8-flash-tts\nProses berjalan: ' + activeJobs.size)
  }
  if (sub === 'suara' || sub === 'voices' || sub === 'voice') {
    const lines = Object.entries(VOICE_TRAITS).map(([name, trait]) => '• ' + name + ' — ' + trait)
    return m.reply('🎙️ *SUARA RESMI GEMINI TTS*\n\n' + lines.join('\n') + '\n\nContoh: Sangkara: Kore (narator, tenang)')
  }
  if (sub === 'help' || sub === 'bantuan' || sub === 'panduan') {
    return m.reply(buildVoGuide(usedPrefix))
  }
  if (sub === 'batal' || sub === 'cancel') {
    keyPrompts.delete(promptKey(m))
    return m.reply('✅ Sesi input API key .vo dibatalkan.')
  }

  // --- API key belum ada: 1 pesan instruksi + state menunggu balasan ----
  const apiKey = await loadVoApiKey()
  if (!apiKey) {
    let sent = null
    try { sent = await m.reply(KEY_PROMPT_TEXT) } catch {}
    keyPrompts.set(promptKey(m), {
      triggerMessageId: String(sent?.key?.id || sent?.id || ''),
      expires: Date.now() + KEY_PROMPT_TTL_MS
    })
    return
  }

  // --- Ambil naskah: inline, reply teks, atau reply .txt ----------------
  let script = raw
  if (!script) {
    try {
      script = (await getQuotedScript(m, conn)) || ''
    } catch (error) {
      return m.reply('❌ ' + (error instanceof VoError ? error.userMessage : 'Gagal membaca naskah yang di-reply.'))
    }
  }
  if (!script.trim()) return m.reply(buildVoGuide(usedPrefix))

  // Parse dulu (tanpa menyentuh API): format salah -> 1 pesan error saja.
  let parsed
  let segments
  try {
    parsed = parseVoScript(script)
    segments = buildVoSegments(parsed)
  } catch (error) {
    return m.reply('❌ ' + (error instanceof VoError ? error.userMessage : 'Format naskah tidak terbaca.'))
  }

  // --- Job lock per chat+pengirim -----------------------------------------
  const key = jobKey(m)
  if (activeJobs.has(key)) {
    return m.reply('⏳ Proses .vo sebelumnya masih berjalan. Tunggu sampai selesai, lalu coba lagi.')
  }
  activeJobs.set(key, Date.now())
  const workDir = await makeWorkDir()
  try {
    // 1 pesan status (satu-satunya pesan sebelum hasil akhir).
    await m.reply('🎙️ Memproses ' + segments.length + ' bagian suara (' + parsed.runs.length + ' RUN), mohon tunggu...')

    const result = await synthesizeVoScript({
      apiKey, scriptText: script, directory: workDir
    })
    const audio = await readFile(result.outputPath)

    // 1 pesan akhir: hasil sebagai dokumen agar tidak terkompresi.
    await conn.sendMessage(m.chat, {
      document: audio,
      mimetype: 'audio/wav',
      fileName: 'narasi.wav',
      caption: '✅ Selesai: ' + result.segmentCount + ' bagian suara, ' + result.runCount + ' RUN, ' +
        result.turnCount + ' giliran bicara — narasi.wav (' + formatBytes(result.outputBytes) + ', mono 24 kHz)'
    }, { quoted: m })
    if (result.warnings?.length) {
      console.log('[VO] Peringatan:', result.warnings.join(' | '))
    }
  } catch (error) {
    // Satu-satunya pesan error: antrean sudah dihentikan di lib/vo.js.
    console.error('[VO] Gagal:', error?.code || error?.name || 'vo-error', error?.message || error)
    const message = error instanceof VoError
      ? error.userMessage
      : 'Gagal membuat voiceover. ' + String(error?.message || 'Coba lagi nanti.').slice(0, 200)
    try { await m.reply('❌ ' + message) } catch {}
  } finally {
    activeJobs.delete(key)
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

// Balasan API key: owner membalas pesan instruksi bot dengan key-nya.
// Dijalankan lewat handler.all (sebelum routing command), hanya untuk
// pesan teks polos yang me-reply prompt .vo di chat itu. Bukan command,
// bukan pesan bot sendiri, dan kedaluwarsa setelah 10 menit.
handler.all = async function (m, context = {}) {
  if (!m?.chat || m.chat === 'status@broadcast') return
  if (wasBotSentMessage(m)) return
  const prompt = keyPrompts.get(promptKey(m))
  if (!prompt) return
  if (!isPlainTextMessage(m)) return
  const submitted = String(m?.text || '').trim()
  if (!submitted || /^[.!/#]/.test(submitted)) return
  if (String(m?.id || m?.key?.id || '') && String(m?.id || m?.key?.id || '') === prompt.triggerMessageId) return
  if (!isReplyToKeyPrompt(m, prompt)) return
  if (!isOwnerContext(context)) return

  if (Date.now() > prompt.expires) {
    keyPrompts.delete(promptKey(m))
    try { await m.reply('⏰ Sesi input API key .vo sudah kedaluwarsa. Ketik .vo lalu balas pesan bot dengan API key yang baru.') } catch {}
    return
  }
  // Balasan ke prompt hanya dianggap key bila satu token tanpa spasi dan
  // cukup panjang (key Google ~39 karakter). Kata pendek / kalimat biasa
  // diabaikan supaya prompt tetap hidup. Key apa pun bentuknya diterima —
  // yang tidak sah baru ketahuan saat generate (API yang menolak).
  if (/\s/.test(submitted) || submitted.length < 20) return
  if (!isValidGeminiApiKey(submitted)) {
    try { await m.reply('❌ API key terlalu panjang (maks 1000 karakter). Pastikan kamu menyalin API key Google AI Studio secara utuh.') } catch {}
    return
  }
  keyPrompts.delete(promptKey(m))
  try {
    await saveVoApiKey(submitted)
  } catch {
    try { await m.reply('❌ Gagal menyimpan API key. Periksa izin folder data di panel.') } catch {}
    return
  }
  // Tutupi isi pesan dari logger/handler lain — key tidak boleh tersimpan
  // di log atau database chat.
  try { m.text = '[VO KEY REDACTED]' } catch {}
  try { await m.reply('✅ API key Google AI Studio berhasil disimpan dan siap digunakan dengan .vo.\nHapus pesan yang berisi API key dari riwayat WhatsApp.') } catch {}
}

handler.help = ['vo <naskah>', 'vo setkey <key>', 'vo delkey', 'vo suara']
handler.tags = ['voice']
handler.command = /^vo$/i
handler.limit = true

export default handler
