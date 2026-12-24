// Resolusi target orang dari mention/reply pesan WhatsApp.
//
// Serializer Baileys (m.quoted.sender, m.mentionedJid) bisa kosong atau
// hanya berisi @lid, terutama setelah protobuf normalization di fork ini.
// Payload mentah (m.rawMessage.message / m.message) masih menyimpan
// contextInfo lengkap: participant, participantAlt/Pn, mentionedJid, dan
// quotedMessage di dalam wrapper ephemeral/viewOnce/deviceSent/dll.
// Helper ini membaca payload mentah itu lebih dulu dan tidak pernah
// mengembalikan JID grup sebagai target orang.

const MAX_DEPTH = 14

export function normalizeJid(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  // Nomor polos (mis. participant.phoneNumber tanpa domain).
  if (/^\+?[\d\s().-]+$/.test(trimmed) && !trimmed.includes('@')) {
    const digits = trimmed.replace(/\D/g, '')
    return digits.length >= 5 ? digits + '@s.whatsapp.net' : ''
  }
  const at = trimmed.lastIndexOf('@')
  if (at <= 0 || at === trimmed.length - 1) return ''
  let user = trimmed.slice(0, at)
  let domain = trimmed.slice(at + 1).toLowerCase()
  // Buang device suffix :NN (62812...:12@s.whatsapp.net).
  user = user.replace(/:\d+$/, '')
  if (domain === 'c.us') domain = 's.whatsapp.net'
  if (!user) return ''
  return user + '@' + domain
}

export function isGroupJid(value) {
  return normalizeJid(value).endsWith('@g.us')
}

export function isUserJid(value) {
  const jid = normalizeJid(value)
  if (!jid) return false
  if (jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return false
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')
}

function safeGet(getter) {
  try { return getter() } catch { return undefined }
}

// Kumpulkan semua contextInfo dari payload pesan, dari yang terluar ke
// terdalam (BFS), menembus wrapper apa pun. Subtree quotedMessage tidak
// dimasuki: contextInfo di dalamnya milik pesan yang dikutip, bukan pesan
// perintah ini.
function collectContextInfos(root) {
  const found = []
  if (!root || typeof root !== 'object') return found
  const seen = new Set()
  const queue = [{ node: root, depth: 0 }]
  while (queue.length) {
    const { node, depth } = queue.shift()
    if (!node || typeof node !== 'object' || seen.has(node) || depth > MAX_DEPTH) continue
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) queue.push({ node: item, depth: depth + 1 })
      continue
    }
    const contextInfo = node.contextInfo
    if (contextInfo && typeof contextInfo === 'object') found.push(contextInfo)
    for (const [key, value] of Object.entries(node)) {
      if (!value || typeof value !== 'object') continue
      if (key === 'contextInfo') {
        // Hanya telusuri field contextInfo selain quotedMessage (mis. tidak
        // ada yang relevan, tapi jangan sampai masuk ke pesan kutipan).
        continue
      }
      queue.push({ node: value, depth: depth + 1 })
    }
  }
  return found
}

function messageRoots(m) {
  if (!m || typeof m !== 'object') return []
  const roots = []
  const raw = safeGet(() => m.rawMessage?.message)
  if (raw && typeof raw === 'object') roots.push(raw)
  const message = safeGet(() => m.message)
  if (message && typeof message === 'object' && message !== raw) roots.push(message)
  const msg = safeGet(() => m.msg)
  if (msg && typeof msg === 'object') roots.push(msg)
  return roots
}

function allContextInfos(m) {
  const infos = []
  const seen = new Set()
  for (const root of messageRoots(m)) {
    for (const info of collectContextInfos(root)) {
      if (!seen.has(info)) {
        seen.add(info)
        infos.push(info)
      }
    }
  }
  return infos
}

/** contextInfo yang memuat quotedMessage (reply), atau null. */
export function getQuotedContextInfo(m) {
  for (const info of allContextInfos(m)) {
    if (info.quotedMessage && typeof info.quotedMessage === 'object') return info
  }
  return null
}

function uniqueUserJids(values) {
  const out = []
  const seen = new Set()
  for (const value of values) {
    const jid = normalizeJid(value)
    if (!jid || !isUserJid(jid) || seen.has(jid)) continue
    seen.add(jid)
    out.push(jid)
  }
  return out
}

// Nomor telepon (@s.whatsapp.net) didahulukan dari @lid, urutan asal
// dipertahankan di dalam kelompok yang sama.
function preferPhoneJids(jids) {
  return [
    ...jids.filter(jid => jid.endsWith('@s.whatsapp.net')),
    ...jids.filter(jid => !jid.endsWith('@s.whatsapp.net'))
  ]
}

/**
 * Kandidat pengirim pesan yang di-reply, dari payload mentah dulu lalu
 * serializer. Tidak pernah berisi JID grup.
 */
export function getQuotedSenderCandidates(m) {
  const info = getQuotedContextInfo(m)
  const candidates = []
  if (info) {
    candidates.push(
      info.participantAlt,
      info.participantPn,
      info.participantPN,
      info.participant
    )
  }
  candidates.push(
    safeGet(() => m?.quotedSenderPN),
    safeGet(() => m?.quoted?.sender)
  )
  return preferPhoneJids(uniqueUserJids(candidates))
}

/** Semua JID yang di-mention, dari payload mentah + serializer + versi PN. */
export function getMentionedJids(m) {
  const values = []
  for (const info of allContextInfos(m)) {
    if (Array.isArray(info.mentionedJid)) values.push(...info.mentionedJid)
  }
  const mentioned = safeGet(() => m?.mentionedJid)
  if (Array.isArray(mentioned)) values.push(...mentioned)
  const mentionedPN = safeGet(() => m?.mentionedJidPN)
  if (Array.isArray(mentionedPN)) values.push(...mentionedPN)
  return uniqueUserJids(values)
}

const PARTICIPANT_ALIAS_FIELDS = [
  'id', 'jid', 'lid', 'phoneNumber', 'phone_number', 'pn',
  'participant', 'participantAlt', 'participantPn', 'participantPN'
]

export function participantAliases(participant) {
  if (!participant || typeof participant !== 'object') return []
  return uniqueUserJids(PARTICIPANT_ALIAS_FIELDS.map(field => participant[field]))
}

/** Peserta grup yang cocok dengan salah satu kandidat lewat alias apa pun. */
export function findParticipant(candidates, participants) {
  if (!Array.isArray(participants) || !participants.length) return null
  const wanted = new Set(uniqueUserJids(Array.isArray(candidates) ? candidates : [candidates]))
  if (!wanted.size) return null
  for (const participant of participants) {
    if (participantAliases(participant).some(alias => wanted.has(alias))) return participant
  }
  return null
}

// Satu entri target = kumpulan alias orang yang sama (mention @lid dan
// versi nomornya adalah satu target, bukan dua).
function targetEntries(m) {
  const entries = []
  const mentioned = uniqueUserJids(Array.isArray(safeGet(() => m?.mentionedJid)) ? m.mentionedJid : [])
  const mentionedPN = Array.isArray(safeGet(() => m?.mentionedJidPN)) ? m.mentionedJidPN : []
  const rawMentioned = []
  for (const info of allContextInfos(m)) {
    if (Array.isArray(info.mentionedJid)) rawMentioned.push(...uniqueUserJids(info.mentionedJid))
  }

  const knownAliases = new Set()
  const pushEntry = (aliases) => {
    const clean = uniqueUserJids(aliases)
    if (!clean.length) return
    if (clean.some(alias => knownAliases.has(alias))) {
      // Alias orang yang sudah ada: gabungkan ke entri lama.
      const existing = entries.find(entry => entry.some(alias => clean.includes(alias)))
      if (existing) {
        for (const alias of clean) {
          if (!existing.includes(alias)) existing.push(alias)
          knownAliases.add(alias)
        }
        return
      }
    }
    entries.push(clean)
    for (const alias of clean) knownAliases.add(alias)
  }

  // Mention dari serializer dipasangkan dengan versi PN-nya per indeks.
  mentioned.forEach((jid, index) => pushEntry([jid, mentionedPN[index]]))
  // Mention yang hanya ada di payload mentah (serializer kosong/terpotong).
  for (const jid of rawMentioned) pushEntry([jid])
  // Versi PN tanpa pasangan serializer.
  if (!mentioned.length) {
    for (const jid of uniqueUserJids(mentionedPN)) pushEntry([jid])
  }

  // Pengirim pesan yang di-reply adalah satu target dengan semua aliasnya.
  pushEntry(getQuotedSenderCandidates(m))
  return entries
}

/**
 * Daftar target orang unik dari mention + reply.
 * Bila participants (metadata grup) diberikan dan kandidat cocok dengan
 * peserta lewat alias mana pun (@lid <-> nomor), yang dikembalikan adalah
 * participant.id persis dari metadata — bentuk yang diterima
 * groupParticipantsUpdate. Kandidat tanpa peserta tetap dikembalikan
 * ternormalisasi, kecuali JID grup yang selalu dibuang.
 */
export function resolveMessageTargets(m, participants) {
  const results = []
  const seen = new Set()
  for (const aliases of targetEntries(m)) {
    const participant = findParticipant(aliases, participants)
    const target = participant?.id ? String(participant.id) : preferPhoneJids(aliases)[0]
    if (!target) continue
    const key = normalizeJid(target) || target
    if (seen.has(key)) continue
    seen.add(key)
    results.push(target)
  }
  return results
}

/** Target pertama (mention didahulukan, lalu reply), atau null. */
export function resolveMessageTarget(m, participants) {
  return resolveMessageTargets(m, participants)[0] || null
}
