import { resolveMessageTarget, findParticipant } from '../../lib/message-target.js'

let handler = async (m, { conn, participants = [], command }) => {
    if (!m.isGroup) throw 'Fitur ini hanya untuk grup!'

    // Target dari mention/reply payload mentah, dicocokkan ke peserta lewat
    // alias @lid <-> nomor; yang dipakai participant.id dari metadata grup.
    const who = resolveMessageTarget(m, participants)
    if (!who) throw `Tag atau reply member yang ingin di${command}!`

    const user = findParticipant([who], participants)
    if (!user) throw 'Member tidak ditemukan di grup ini!'

    const targetId = user.id || who

    if (command === 'promote') {
        if (user.admin) throw 'Dia sudah menjadi admin!'
        await conn.groupParticipantsUpdate(m.chat, [targetId], 'promote')
        m.reply(`✅ Berhasil mempromosikan @${String(targetId).split('@')[0]} menjadi admin.`, null, {
            mentions: [targetId]
        })
    }

    if (command === 'demote') {
        if (!user.admin) throw 'Dia bukan admin!'
        await conn.groupParticipantsUpdate(m.chat, [targetId], 'demote')
        m.reply(`✅ Berhasil menurunkan @${String(targetId).split('@')[0]} dari admin.`, null, {
            mentions: [targetId]
        })
    }
}

handler.help = ['promote @user', 'demote @user']
handler.tags = ['group']
handler.command = /^(promote|demote)$/i

handler.group = true
handler.admin = true
handler.botAdmin = true

export default handler
