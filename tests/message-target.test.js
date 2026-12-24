import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeJid,
  getQuotedContextInfo,
  getQuotedSenderCandidates,
  getMentionedJids,
  resolveMessageTargets,
  resolveMessageTarget
} from '../lib/message-target.js'
import { planStickerVideo } from '../lib/sticker-duration.js'
import kick from '../plugins/group/kick.js'
import promote from '../plugins/group/promote.js'

const GROUP = '120363000000000000@g.us'
const USER_PN = '6281200000001@s.whatsapp.net'
const USER_LID = '100000000000001@lid'
const ADMIN_PN = '6281200000002@s.whatsapp.net'
const ADMIN_LID = '100000000000002@lid'
const BOT_PN = '6281200000009@s.whatsapp.net'

function replyMessage(contextInfo, text = '.kick') {
  return {
    isGroup: true,
    chat: GROUP,
    mentionedJid: [],
    quoted: null,
    rawMessage: {
      message: {
        extendedTextMessage: { text, contextInfo }
      }
    }
  }
}

test('normalizeJid strips device suffix and maps @c.us', () => {
  assert.equal(normalizeJid('6281200000001:12@s.whatsapp.net'), USER_PN)
  assert.equal(normalizeJid('6281200000001@c.us'), USER_PN)
  assert.equal(normalizeJid(''), '')
  assert.equal(normalizeJid(null), '')
})

test('reply extendedText participant nomor terbaca walau m.quoted null', () => {
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: USER_PN,
    quotedMessage: { conversation: 'halo' }
  })
  assert.deepEqual(getQuotedSenderCandidates(m), [USER_PN])
  assert.deepEqual(resolveMessageTargets(m), [USER_PN])
})

test('participant @lid + participantAlt nomor: nomor didahulukan', () => {
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: USER_LID,
    participantAlt: USER_PN,
    quotedMessage: { conversation: 'halo' }
  })
  assert.deepEqual(getQuotedSenderCandidates(m), [USER_PN, USER_LID])
  // Metadata peserta ber-id @lid: yang dikembalikan participant.id persis.
  const participants = [{ id: USER_LID, phoneNumber: USER_PN }]
  assert.deepEqual(resolveMessageTargets(m, participants), [USER_LID])
  // Metadata peserta ber-id nomor dengan alias lid: id nomor yang dipakai.
  const participantsPn = [{ id: USER_PN, lid: USER_LID }]
  assert.deepEqual(resolveMessageTargets(m, participantsPn), [USER_PN])
})

test('wrapper deviceSentMessage dan ephemeralMessage ditembus', () => {
  const contextInfo = {
    stanzaId: 'ABC',
    participant: USER_LID,
    participantPn: USER_PN,
    quotedMessage: { conversation: 'halo' }
  }
  const deviceSent = {
    isGroup: true,
    chat: GROUP,
    quoted: null,
    rawMessage: {
      message: {
        deviceSentMessage: {
          message: { extendedTextMessage: { text: '.kick', contextInfo } }
        }
      }
    }
  }
  assert.equal(getQuotedContextInfo(deviceSent)?.stanzaId, 'ABC')
  assert.deepEqual(resolveMessageTargets(deviceSent), [USER_PN])

  const ephemeral = {
    isGroup: true,
    chat: GROUP,
    quoted: null,
    message: {
      ephemeralMessage: {
        message: {
          viewOnceMessage: {
            message: { extendedTextMessage: { text: '.kick', contextInfo } }
          }
        }
      }
    }
  }
  assert.deepEqual(resolveMessageTargets(ephemeral), [USER_PN])
})

test('mention @lid cocok ke peserta ber-id nomor dan sebaliknya', () => {
  const mentionLid = {
    isGroup: true,
    chat: GROUP,
    quoted: null,
    rawMessage: {
      message: {
        extendedTextMessage: {
          text: '.kick @user',
          contextInfo: { mentionedJid: [USER_LID] }
        }
      }
    }
  }
  assert.deepEqual(getMentionedJids(mentionLid), [USER_LID])
  assert.deepEqual(
    resolveMessageTargets(mentionLid, [{ id: USER_PN, lid: USER_LID }]),
    [USER_PN]
  )

  const mentionPn = {
    isGroup: true,
    chat: GROUP,
    quoted: null,
    mentionedJid: [USER_PN],
    rawMessage: { message: { conversation: '.kick @user' } }
  }
  assert.deepEqual(
    resolveMessageTargets(mentionPn, [{ id: USER_LID, phoneNumber: USER_PN }]),
    [USER_LID]
  )
})

test('quoted tanpa participant tidak menghasilkan JID grup', () => {
  const m = replyMessage({ stanzaId: 'ABC', quotedMessage: { conversation: 'halo' } })
  m.quoted = { sender: GROUP }
  assert.deepEqual(getQuotedSenderCandidates(m), [])
  assert.deepEqual(resolveMessageTargets(m, [{ id: USER_PN }]), [])
  assert.equal(resolveMessageTarget(m), null)
})

test('kick reply @lid memanggil groupParticipantsUpdate dengan id peserta tepat', async () => {
  const calls = []
  const replies = []
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: USER_LID,
    participantAlt: USER_PN,
    quotedMessage: { conversation: 'pesan member' }
  })
  m.reply = async (text, _chat, options) => { replies.push({ text, options }) }
  const conn = {
    user: { jid: BOT_PN, id: BOT_PN },
    groupParticipantsUpdate: async (chat, targets, action) => {
      calls.push({ chat, targets, action })
      return targets.map(jid => ({ jid, status: '200' }))
    }
  }
  const participants = [
    { id: USER_PN, lid: USER_LID },
    { id: BOT_PN, admin: 'admin' }
  ]
  await kick(m, { conn, participants })
  assert.deepEqual(calls, [{ chat: GROUP, targets: [USER_PN], action: 'remove' }])
  assert.match(replies[0].text, /berhasil dikeluarkan/)
  assert.deepEqual(replies[0].options.mentions, [USER_PN])
})

test('kick menolak admin yang di-reply lewat @lid', async () => {
  const calls = []
  const replies = []
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: ADMIN_LID,
    participantAlt: ADMIN_PN,
    quotedMessage: { conversation: 'pesan admin' }
  })
  m.reply = async (text, _chat, options) => { replies.push({ text, options }) }
  const conn = {
    user: { jid: BOT_PN, id: BOT_PN },
    groupParticipantsUpdate: async (...args) => { calls.push(args); return [] }
  }
  const participants = [
    { id: ADMIN_PN, lid: ADMIN_LID, admin: 'admin' },
    { id: BOT_PN, admin: 'admin' }
  ]
  await kick(m, { conn, participants })
  assert.deepEqual(calls, [])
  assert.match(replies[0].text, /admin grup tidak bisa dikeluarkan/)
})

test('kick tag + reply sekaligus didedupe per orang', async () => {
  const calls = []
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: USER_LID,
    participantAlt: USER_PN,
    mentionedJid: [USER_LID, ADMIN_PN],
    quotedMessage: { conversation: 'pesan member' }
  })
  m.reply = async () => {}
  const conn = {
    user: { jid: BOT_PN, id: BOT_PN },
    groupParticipantsUpdate: async (chat, targets, action) => {
      calls.push({ chat, targets, action })
      return targets.map(jid => ({ jid, status: 200 }))
    }
  }
  const participants = [
    { id: USER_PN, lid: USER_LID },
    { id: ADMIN_PN, lid: ADMIN_LID },
    { id: BOT_PN, admin: 'admin' }
  ]
  await kick(m, { conn, participants })
  assert.deepEqual(calls.map(call => call.targets), [[USER_PN], [ADMIN_PN]])
})

test('promote reply @lid bekerja dengan id peserta metadata', async () => {
  const calls = []
  const replies = []
  const m = replyMessage({
    stanzaId: 'ABC',
    participant: USER_LID,
    participantAlt: USER_PN,
    quotedMessage: { conversation: 'pesan member' }
  }, '.promote')
  m.reply = async (text, _chat, options) => { replies.push({ text, options }) }
  const conn = {
    user: { jid: BOT_PN, id: BOT_PN },
    groupParticipantsUpdate: async (chat, targets, action) => {
      calls.push({ chat, targets, action })
      return targets.map(jid => ({ jid, status: '200' }))
    }
  }
  const participants = [{ id: USER_LID, phoneNumber: USER_PN }, { id: BOT_PN, admin: 'admin' }]
  await promote(m, { conn, participants, command: 'promote' })
  assert.deepEqual(calls, [{ chat: GROUP, targets: [USER_LID], action: 'promote' }])
  assert.match(replies[0].text, /Berhasil mempromosikan/)
})

test('sticker video >10 detik tidak ditolak, dipotong 10 detik pertama', () => {
  assert.deepEqual(planStickerVideo(30, 10), {
    reject: false,
    originalSeconds: 30,
    trimSeconds: 10
  })
  assert.deepEqual(planStickerVideo(5, 10), {
    reject: false,
    originalSeconds: 5,
    trimSeconds: null
  })
  assert.equal(planStickerVideo(undefined, 10).reject, false)
  assert.equal(planStickerVideo('bukan angka', 10).trimSeconds, null)
})
