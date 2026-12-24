import { resolveMessageTargets, findParticipant, normalizeJid } from '../../lib/message-target.js'

let handler = async (m, { conn, reply, participants = [] }) => {
  const send = async (text, mentions = []) => {
    if (mentions.length && typeof m.reply === 'function') {
      return m.reply(text, null, { mentions })
    }
    if (typeof reply === 'function') return reply(text)
    return m.reply(text)
  }

  if (!m.isGroup)
    return send('❌ Perintah ini hanya bisa digunakan di grup.')

  // Semua yang di-tag + pengirim pesan yang di-reply sekaligus, dibaca dari
  // payload mentah juga (serializer m.quoted/m.mentionedJid bisa kosong atau
  // hanya @lid). Target dicocokkan ke peserta grup lewat alias @lid/nomor
  // dan dikembalikan sebagai participant.id persis dari metadata grup.
  const targets = resolveMessageTargets(m, participants)

  if (!targets.length)
    return send('❌ Tag atau reply orang yang ingin dikeluarkan.')

  const botAliases = [conn.user?.jid, conn.user?.id, conn.user?.lid]
    .map(normalizeJid).filter(Boolean)
  const botParticipant = findParticipant(botAliases, participants)

  const results = []
  for (const target of targets) {
    const participant = findParticipant([target], participants)
    const label = '@' + String(target).split('@')[0]

    if (botAliases.includes(normalizeJid(target)) ||
        (botParticipant && participant && participant === botParticipant)) {
      results.push({ target, label, ok: false, note: 'dilewati, itu bot sendiri' })
      continue
    }
    if (participant?.admin) {
      results.push({ target, label, ok: false, note: 'dilewati, admin grup tidak bisa dikeluarkan' })
      continue
    }

    try {
      const res = await conn.groupParticipantsUpdate(m.chat, [target], 'remove')
      const entry = Array.isArray(res)
        ? (res.find(item => normalizeJid(item?.jid) === normalizeJid(target)) || res[0])
        : null
      const status = entry?.status
      if (!Array.isArray(res) || status === '200' || status === 200) {
        results.push({ target, label, ok: true, note: 'berhasil dikeluarkan' })
      } else {
        results.push({
          target, label, ok: false,
          note: 'gagal dikeluarkan' + (status != null && status !== '' ? ' (status ' + status + ')' : '')
        })
      }
    } catch (e) {
      console.error('[KICK ERROR]', e)
      results.push({
        target, label, ok: false,
        note: 'gagal dikeluarkan' + (e?.message ? ' (' + String(e.message).slice(0, 120) + ')' : '')
      })
    }
  }

  const lines = results.map(result =>
    (result.ok ? '✅ ' : '❌ ') + result.label + ' — ' + result.note + '.')
  return send(lines.join('\n'), results.map(result => result.target))
}

handler.help = ['kick @user', 'kick (reply pesan)']
handler.tags = ['group']
handler.command = ['kick']

handler.admin = true
handler.botAdmin = true

export default handler
