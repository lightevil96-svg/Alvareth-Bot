import { getQuotedContextInfo } from '../../lib/message-target.js'

const handler = async (m, { conn }) => {
  // Baca contextInfo dari payload mentah (menembus wrapper ephemeral/
  // viewOnce/deviceSent), bukan m.message.extendedTextMessage langsung yang
  // bisa undefined/crash untuk bentuk pesan lain.
  const contextInfo = getQuotedContextInfo(m)
  const stanzaId = contextInfo?.stanzaId
  // Untuk kunci hapus, participant persis dari contextInfo yang dipakai
  // (bisa @lid), bukan versi nomornya.
  const participant = contextInfo?.participant ||
    contextInfo?.participantAlt ||
    contextInfo?.participantPn ||
    contextInfo?.participantPN

  if (stanzaId && (participant || !m.isGroup)) {
    let fromMe = false
    try { fromMe = m.quoted?.fromMe === true } catch {}
    return conn.sendMessage(m.chat, {
      delete: {
        remoteJid: m.chat,
        fromMe,
        id: stanzaId,
        ...(participant ? { participant } : {})
      }
    })
  }

  let quotedKey = null
  try { quotedKey = m.quoted?.vM?.key || null } catch {}
  if (quotedKey) return conn.sendMessage(m.chat, { delete: quotedKey })

  throw 'Reply pesan yang ingin dihapus'
}

handler.help = ['del', 'delete', 'd']
handler.tags = ['group']
handler.command = /^(delete|del|hps|hapus|erase|d)$/i
handler.admin = false

export default handler
