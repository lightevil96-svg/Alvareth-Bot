import test from 'node:test'
import assert from 'node:assert/strict'
import { getDirectMediaInfo, downloadDirectMedia } from '../lib/direct-media.js'

const videoBuffer = Buffer.from('mock-direct-video-bytes')

// Live failure shape (2026-12-24): own forwarded video sent with caption
// ".sa" arrives wrapped in deviceSentMessage; the serializer node lost its
// mimetype/url and m.download was deleted, while the raw payload kept the
// full media node.
const captionVideoMessage = (mediaOverrides = {}) => ({
  key: { id: 'direct-video-1', fromMe: true },
  mtype: 'videoMessage',
  mediaType: 'videoMessage',
  msg: { caption: '.sa' },
  message: { videoMessage: { caption: '.sa' } },
  rawMessage: {
    key: { id: 'direct-video-1', fromMe: true },
    message: {
      deviceSentMessage: {
        message: {
          videoMessage: {
            caption: '.sa',
            seconds: 3,
            url: 'https://example.invalid/media',
            directPath: '/v/direct-video',
            mediaKey: Buffer.from('direct-media-key'),
            ...mediaOverrides
          }
        }
      }
    }
  }
})

test('Caption video in deviceSentMessage resolves from raw payload without serializer mime/download', async () => {
  const m = captionVideoMessage()
  assert.equal(typeof m.download, 'undefined')

  const info = getDirectMediaInfo(m)
  assert.equal(info?.type, 'videoMessage')
  assert.equal(info?.source, 'raw')
  assert.equal(info?.mime, 'video/mp4')
  assert.equal(info?.seconds, 3)
  assert.equal(info?.caption, '.sa')

  const calls = []
  const conn = {
    downloadM: async (media, type) => {
      calls.push({ media, type })
      return videoBuffer
    }
  }
  assert.deepEqual(await downloadDirectMedia(m, conn), videoBuffer)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].type, 'video')
  assert.equal(calls[0].media.directPath, '/v/direct-video')
  assert.ok(Buffer.isBuffer(calls[0].media.mediaKey))
})

test('Raw node without url/directPath falls back to cached original by message id', async () => {
  const m = captionVideoMessage({ url: undefined, directPath: undefined })
  const seen = []
  const conn = {
    loadMessage: id => {
      assert.equal(id, 'direct-video-1')
      return {
        key: { id },
        message: {
          videoMessage: {
            caption: '.sa',
            seconds: 3,
            mimetype: 'video/mp4',
            directPath: '/v/cached-video',
            mediaKey: Buffer.from('cached-key')
          }
        }
      }
    },
    downloadM: async media => {
      seen.push(media.directPath || null)
      return media.directPath ? videoBuffer : Buffer.alloc(0)
    }
  }
  assert.deepEqual(await downloadDirectMedia(m, conn), videoBuffer)
  assert.deepEqual(seen, [null, '/v/cached-video'])
})

test('Expired media is refreshed once via updateMediaMessage', async () => {
  const m = captionVideoMessage({ url: undefined, directPath: undefined })
  let refreshCalls = 0
  const conn = {
    downloadM: async media => (media.directPath === '/v/refreshed-video' ? videoBuffer : Buffer.alloc(0)),
    updateMediaMessage: async message => {
      refreshCalls++
      assert.equal(message.key.id, 'direct-video-1')
      return {
        key: { id: 'direct-video-1' },
        message: {
          videoMessage: {
            caption: '.sa',
            seconds: 3,
            mimetype: 'video/mp4',
            directPath: '/v/refreshed-video',
            mediaKey: Buffer.from('refreshed-key')
          }
        }
      }
    }
  }
  assert.deepEqual(await downloadDirectMedia(m, conn), videoBuffer)
  assert.equal(refreshCalls, 1)
})

test('Quoted media is never mistaken for direct caption media', async () => {
  const m = {
    key: { id: 'reply-1' },
    rawMessage: {
      key: { id: 'reply-1' },
      message: {
        extendedTextMessage: {
          text: '.sa',
          contextInfo: {
            stanzaId: 'quoted-video-1',
            quotedMessage: {
              videoMessage: {
                mimetype: 'video/mp4',
                directPath: '/v/quoted-video',
                mediaKey: Buffer.from('quoted-key')
              }
            }
          }
        }
      }
    }
  }
  assert.equal(getDirectMediaInfo(m), null)
  let downloadCalls = 0
  const conn = { downloadM: async () => { downloadCalls++; return videoBuffer } }
  assert.equal(await downloadDirectMedia(m, conn), null)
  assert.equal(downloadCalls, 0)
})

test('Direct image caption wins over quoted audio in the same message', () => {
  const m = {
    key: { id: 'image-caption-1' },
    rawMessage: {
      key: { id: 'image-caption-1' },
      message: {
        imageMessage: {
          caption: '.sa',
          mimetype: 'image/jpeg',
          directPath: '/v/direct-image',
          mediaKey: Buffer.from('image-key'),
          contextInfo: {
            stanzaId: 'quoted-audio-1',
            quotedMessage: {
              audioMessage: { mimetype: 'audio/ogg', directPath: '/v/quoted-audio' }
            }
          }
        }
      }
    }
  }
  const info = getDirectMediaInfo(m)
  assert.equal(info?.type, 'imageMessage')
  assert.equal(info?.media.directPath, '/v/direct-image')
})

test('Custom m.download is a late fallback; tagged prototype download is not recursed into', async () => {
  const m = captionVideoMessage({ url: undefined, directPath: undefined })
  const conn = { downloadM: async () => Buffer.alloc(0) }

  m.download = async () => videoBuffer
  assert.deepEqual(await downloadDirectMedia(m, conn), videoBuffer)

  let taggedCalls = 0
  const tagged = async () => { taggedCalls++; return videoBuffer }
  tagged.__alvarethDirectDownload = true
  m.download = tagged
  assert.equal(await downloadDirectMedia(m, conn), null)
  assert.equal(taggedCalls, 0)
})

test('downloadContentFromMessage stream is used when downloadM returns empty', async () => {
  const m = captionVideoMessage()
  const conn = { downloadM: async () => Buffer.alloc(0) }
  const downloadContentFromMessage = async (media, type) => {
    assert.equal(type, 'video')
    assert.equal(media.directPath, '/v/direct-video')
    return (async function* () {
      yield Buffer.from('mock-direct-')
      yield Buffer.from('video-bytes')
    })()
  }
  assert.deepEqual(
    await downloadDirectMedia(m, conn, { downloadContentFromMessage }),
    videoBuffer
  )
})

test('Ephemeral and document-with-caption wrappers expose direct media', () => {
  const ephemeral = {
    rawMessage: {
      message: {
        ephemeralMessage: {
          message: {
            imageMessage: { caption: '.s', directPath: '/v/ephemeral-image' }
          }
        }
      }
    }
  }
  assert.equal(getDirectMediaInfo(ephemeral)?.type, 'imageMessage')
  assert.equal(getDirectMediaInfo(ephemeral)?.mime, 'image/jpeg')

  const documentCaption = {
    rawMessage: {
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              caption: '.s',
              mimetype: 'video/mp4',
              directPath: '/v/document-video'
            }
          }
        }
      }
    }
  }
  const info = getDirectMediaInfo(documentCaption)
  assert.equal(info?.type, 'documentMessage')
  assert.equal(info?.mime, 'video/mp4')
})
