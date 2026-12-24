/**
 * Group allowlist manager for Alvareth Bot.
 *
 * Commands are owner-only and private-chat-only:
 * .groupaccess help
 * .groupaccess status
 * .groupaccess list
 * .groupaccess add <group-id@g.us>
 * .groupaccess remove <group-id@g.us>
 * .groupaccess on
 * .groupaccess off
 * .groupaccess swgc list
 * .groupaccess swgc add <group-id@g.us>
 * .groupaccess swgc remove <group-id@g.us>
 *
 * enabled=true means ONLY listed groups are processed.
 * enabled=false disables the restriction and allows all groups.
 */
import { readGroupsCache, resolveSwgcAllowedGroups } from '../../lib/group-directory.js'

const handler = async (m, { conn, args, usedPrefix, command }) => {
  // This fork's serialized message may not expose reply(); use the connection fallback.
  const reply = async text => {
    if (typeof m.reply === 'function') return m.reply(text)
    const chat = m.chat || m.key?.remoteJid
    if (!chat || typeof conn?.sendMessage !== 'function') throw new Error('Tidak dapat membalas: chat atau conn.sendMessage tidak tersedia.')
    return conn.sendMessage(chat, { text: String(text) }, m.key ? { quoted: m } : {})
  }

  const settings = global.db.data.settings || (global.db.data.settings = {})
  const access = settings.groupAccess || (settings.groupAccess = {
    enabled: true,
    allowedGroups: ['120363424686467256@g.us'],
    updatedAt: 0,
    updatedBy: ''
  })

  if (!Array.isArray(access.allowedGroups)) access.allowedGroups = []
  access.enabled = access.enabled !== false

  const action = String(args[0] || 'help').toLowerCase()
  const suppliedId = String(args[1] || '').trim()
  const save = async () => {
    access.updatedAt = Date.now()
    access.updatedBy = m.sender || 'unknown'
    await global.db.write()
  }
  const help = [
    '*🔐 PENGATURAN AKSES GRUP*',
    '',
    'Fitur ini membuat bot hanya memproses pesan dari grup yang masuk daftar izin.',
    '',
    '*Perintah:*',
    '• ' + usedPrefix + command + ' help — panduan',
    '• ' + usedPrefix + command + ' status — status fitur',
    '• ' + usedPrefix + command + ' list — daftar grup diizinkan',
    '• ' + usedPrefix + command + ' add <ID_GRUP> — izinkan grup',
    '• ' + usedPrefix + command + ' remove <ID_GRUP> — cabut izin grup',
    '• ' + usedPrefix + command + ' on — aktifkan pembatasan',
    '• ' + usedPrefix + command + ' off — nonaktifkan pembatasan',
    '• ' + usedPrefix + command + ' swgc list — grup yang boleh .swgc',
    '• ' + usedPrefix + command + ' swgc add <ID_GRUP> — izinkan .swgc ke grup',
    '• ' + usedPrefix + command + ' swgc remove <ID_GRUP> — cabut izin .swgc grup',
    '',
    '*Cara kerja:*',
    '• ON: hanya grup yang terdaftar yang akan dilayani.',
    '• OFF: semua grup boleh menggunakan bot.',
    '• Chat pribadi tetap bisa digunakan untuk mengatur fitur ini.',
    '• Saat ON dan daftar kosong, semua grup akan diabaikan.',
    '',
    '*Format ID grup:* harus berakhiran @g.us',
    'Contoh: 120363012345678901@g.us',
    'ID grup bisa dilihat pada log terminal saat ada pesan masuk dari grup.'
  ].join('\n')

  if (action === 'help') return reply(help)

  // Izin .swgc per grup: settings.swgcAccess yang sama dengan panel
  // menu Grup (kolom Boleh .swgc). Panel jalur utama; ini cadangan owner.
  if (action === 'swgc') {
    const sub = String(args[1] || 'list').toLowerCase()
    const swgcId = String(args[2] || '').trim()
    const names = new Map(readGroupsCache().groups.map(group => [group.id, group.subject]))
    const label = id => (names.get(id) ? names.get(id) + ' — ' : '') + id

    if (sub === 'list') {
      const allowed = resolveSwgcAllowedGroups(settings)
      const source = Array.isArray(settings.swgcAccess?.allowedGroups)
        ? 'pengaturan .swgc (panel/perintah ini)'
        : 'fallback daftar grup yang diizinkan bot (belum pernah diatur khusus .swgc)'
      if (!allowed.length) {
        return reply('Belum ada grup yang diizinkan untuk .swgc.\nTambahkan dengan:\n' + usedPrefix + command + ' swgc add <ID_GRUP>\natau centang di panel menu Grup kolom Boleh .swgc lalu Simpan.')
      }
      return reply('*📣 GRUP YANG BOLEH .SWGC*\nSumber: ' + source + '\n\n' +
        allowed.map((id, i) => (i + 1) + '. ' + label(id)).join('\n'))
    }

    if (sub === 'add' || sub === 'remove' || sub === 'del' || sub === 'delete') {
      if (!swgcId || !swgcId.endsWith('@g.us') || /\s/.test(swgcId)) {
        return reply('❌ ID grup tidak valid. ID harus berakhiran @g.us.\nContoh:\n' + usedPrefix + command + ' swgc ' + sub + ' 120363012345678901@g.us')
      }
      // Mulai dari daftar efektif saat ini agar fallback lama tidak hilang
      // begitu pengaturan khusus .swgc pertama kali ditulis.
      const current = resolveSwgcAllowedGroups(settings)
      if (sub === 'add' && current.includes(swgcId) && Array.isArray(settings.swgcAccess?.allowedGroups)) {
        return reply('ℹ️ Grup tersebut sudah boleh .swgc:\n' + label(swgcId))
      }
      const next = sub === 'add'
        ? [...new Set([...current, swgcId])]
        : current.filter(id => id !== swgcId)
      if (sub !== 'add' && next.length === current.length && Array.isArray(settings.swgcAccess?.allowedGroups)) {
        return reply('ℹ️ Grup tidak ditemukan dalam daftar boleh .swgc:\n' + label(swgcId))
      }
      settings.swgcAccess = {
        allowedGroups: next,
        updatedAt: Date.now(),
        updatedBy: m.sender || 'owner'
      }
      await global.db.write()
      return reply(sub === 'add'
        ? '✅ Grup sekarang boleh .swgc:\n' + label(swgcId)
        : '✅ Izin .swgc grup dicabut:\n' + label(swgcId))
    }

    return reply('❓ Sub-perintah .swgc tidak dikenal. Pakai list, add, atau remove.\n\n' + help)
  }

  if (action === 'status') {
    return reply([
      '*🔐 STATUS AKSES GRUP*',
      'Pembatasan: ' + (access.enabled ? 'AKTIF (allowlist)' : 'NONAKTIF (semua grup diizinkan)'),
      'Jumlah grup diizinkan: ' + access.allowedGroups.length,
      'Perilaku: ' + (access.enabled
        ? (access.allowedGroups.length ? 'Hanya grup dalam daftar yang direspons.' : 'Semua grup diblokir sampai ada grup yang ditambahkan.')
        : 'Semua grup dapat menggunakan bot.'),
      'Perintah bantuan: ' + usedPrefix + command + ' help'
    ].join('\n'))
  }

  if (action === 'list') {
    if (!access.allowedGroups.length) {
      return reply('Daftar izin grup masih kosong.\nTambahkan grup dengan:\n' + usedPrefix + command + ' add <ID_GRUP>')
    }
    return reply('*📋 GRUP YANG DIIZINKAN*\n\n' + access.allowedGroups.map((id, i) => (i + 1) + '. ' + id).join('\n'))
  }

  if (action === 'on') {
    access.enabled = true
    await save()
    return reply('✅ Pembatasan grup AKTIF. Bot hanya merespons grup dalam daftar izin.')
  }

  if (action === 'off') {
    access.enabled = false
    await save()
    return reply('⚠️ Pembatasan grup NONAKTIF. Semua grup kembali dapat menggunakan bot.')
  }

  if (action === 'add') {
    if (!suppliedId || !suppliedId.endsWith('@g.us') || /\s/.test(suppliedId)) {
      return reply('❌ ID grup tidak valid. ID harus berakhiran @g.us.\nContoh:\n' + usedPrefix + command + ' add 120363012345678901@g.us\n\nKetik ' + usedPrefix + command + ' help untuk panduan.')
    }
    if (access.allowedGroups.includes(suppliedId)) {
      return reply('ℹ️ Grup tersebut sudah ada dalam daftar izin:\n' + suppliedId)
    }
    access.allowedGroups.push(suppliedId)
    await save()
    return reply('✅ Grup berhasil diizinkan:\n' + suppliedId + '\n\nStatus pembatasan: ' + (access.enabled ? 'AKTIF' : 'NONAKTIF') + '.')
  }

  if (action === 'remove' || action === 'del' || action === 'delete') {
    if (!suppliedId) return reply('Gunakan: ' + usedPrefix + command + ' remove <ID_GRUP>')
    const before = access.allowedGroups.length
    access.allowedGroups = access.allowedGroups.filter(id => id !== suppliedId)
    if (access.allowedGroups.length === before) {
      return reply('ℹ️ Grup tidak ditemukan dalam daftar izin:\n' + suppliedId)
    }
    await save()
    return reply('✅ Izin grup dicabut:\n' + suppliedId + '\nJika pembatasan aktif, bot akan mengabaikan pesan berikutnya dari grup tersebut.')
  }

  return reply('❓ Perintah tidak dikenal.\n\n' + help)
}

handler.help = ['groupaccess']
handler.tags = ['owner']
handler.command = /^(groupaccess|gaccess)$/i
handler.owner = true
handler.private = true

export default handler
