import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCommandMediaInfo } from '../lib/command-media.js'

const imageBuffer = Buffer.from('mock-meme-image-bytes')

// Live failure shape (2026-12-24): ".smeme sing sabar" replying to an image
// was rejected with "Balas media dengan perintah" because the serializer /
// reply-preview node had lost its mimetype, while the raw payload and the
// cached original still carried the full image node.
test('Reply image without serializer mimetype resolves via raw payload and cache', async () => {
  const m = {
    key: { id: 'cmd-1' },
    quoted: { msg: {}, mimetype: '' },
    rawMessage: {
      key: { id: 'cmd-1' },
      message: {
        extendedTextMessage: {
          text: '.smeme sing sabar',
          contextInfo: {
            stanzaId: 'quoted-image-1',
            quotedMessage: {
              // Preview node: no mimetype, no routable download fields.
              imageMessage: { caption: '', fileSha256: Buffer.from('sha') }
            }
          }
        }
      }
    }
  }
  const downloads = []
  const conn = {
    loadMessage: id => {
      assert.equal(id, 'quoted-image-1')
      return {
        key: { id },
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            directPath: '/v/quoted-image',
            mediaKey: Buffer.from('quoted-key')
          }
        }
      }
    },
    downloadM: async (media, type) => {
      downloads.push({ directPath: media.directPath || null, type })
      return media.directPath ? imageBuffer : Buffer.alloc(0)
    }
  }

  const media = await resolveCommandMediaInfo(m, conn)
  assert.equal(media?.source, 'quoted')
  assert.equal(media?.type, 'imageMessage')
  assert.equal(media?.mime, 'image/jpeg')
  assert.deepEqual(await media.download(), imageBuffer)
  assert.deepEqual(downloads, [{ directPath: '/v/quoted-image', type: 'image' }])
})

test('Reply image preview with routable node but no mimetype still classifies as image', async () => {
  const m = {
    rawMessage: {
      message: {
        extendedTextMessage: {
          text: '.smeme | sing sabar',
          contextInfo: {
            stanzaId: 'quoted-image-2',
            quotedMessage: {
              imageMessage: {
                directPath: '/v/preview-image',
                mediaKey: Buffer.from('preview-key')
              }
            }
          }
        }
      }
    }
  }
  const conn = {
    downloadM: async (media, type) => {
      assert.equal(type, 'image')
      assert.equal(media.directPath, '/v/preview-image')
      return imageBuffer
    }
  }
  const media = await resolveCommandMediaInfo(m, conn)
  assert.equal(media?.source, 'quoted')
  assert.equal(media?.mime, 'image/jpeg')
  assert.deepEqual(await media.download(), imageBuffer)
})

test('Caption image in deviceSentMessage without serializer mime resolves as direct', async () => {
  const m = {
    key: { id: 'caption-image-1', fromMe: true },
    mtype: 'imageMessage',
    msg: { caption: '.smeme sing sabar | 😌' },
    message: { imageMessage: { caption: '.smeme sing sabar | 😌' } },
    rawMessage: {
      key: { id: 'caption-image-1', fromMe: true },
      message: {
        deviceSentMessage: {
          message: {
            imageMessage: {
              caption: '.smeme sing sabar | 😌',
              directPath: '/v/caption-image',
              mediaKey: Buffer.from('caption-key')
            }
          }
        }
      }
    }
  }
  const conn = {
    downloadM: async (media, type) => {
      assert.equal(type, 'image')
      assert.equal(media.directPath, '/v/caption-image')
      return imageBuffer
    }
  }
  const media = await resolveCommandMediaInfo(m, conn)
  assert.equal(media?.source, 'direct')
  assert.equal(media?.type, 'imageMessage')
  assert.equal(media?.mime, 'image/jpeg')
  assert.deepEqual(await media.download(), imageBuffer)
})

test('Reply to text plus caption image: direct caption media wins', async () => {
  const m = {
    key: { id: 'caption-image-2' },
    rawMessage: {
      key: { id: 'caption-image-2' },
      message: {
        imageMessage: {
          caption: '.smeme atas|bawah',
          directPath: '/v/direct-wins',
          mediaKey: Buffer.from('direct-key'),
          contextInfo: {
            stanzaId: 'quoted-text-1',
            quotedMessage: { conversation: 'pesan teks biasa' }
          }
        }
      }
    }
  }
  const conn = {
    loadMessage: () => ({
      key: { id: 'quoted-text-1' },
      message: { conversation: 'pesan teks biasa' }
    }),
    downloadM: async media => {
      assert.equal(media.directPath, '/v/direct-wins')
      return imageBuffer
    }
  }
  const media = await resolveCommandMediaInfo(m, conn)
  assert.equal(media?.source, 'direct')
  assert.equal(media?.mime, 'image/jpeg')
  assert.deepEqual(await media.download(), imageBuffer)
})

test('Quoted media wins over caption media, matching old meme.js behavior', async () => {
  const m = {
    rawMessage: {
      message: {
        imageMessage: {
          caption: '.smeme atas|bawah',
          directPath: '/v/caption-image',
          contextInfo: {
            stanzaId: 'quoted-image-3',
            quotedMessage: {
              imageMessage: { directPath: '/v/quoted-wins', mediaKey: Buffer.from('k') }
            }
          }
        }
      }
    }
  }
  const conn = {
    downloadM: async media => {
      assert.equal(media.directPath, '/v/quoted-wins')
      return imageBuffer
    }
  }
  const media = await resolveCommandMediaInfo(m, conn)
  assert.equal(media?.source, 'quoted')
  assert.deepEqual(await media.download(), imageBuffer)
})

test('No media anywhere resolves to null so the plugin can explain usage', async () => {
  const textOnly = {
    rawMessage: {
      message: { extendedTextMessage: { text: '.smeme sing sabar' } }
    }
  }
  assert.equal(await resolveCommandMediaInfo(textOnly, {}), null)

  const replyTextOnly = {
    rawMessage: {
      message: {
        extendedTextMessage: {
          text: '.smeme sing sabar',
          contextInfo: {
            stanzaId: 'quoted-text-2',
            quotedMessage: { conversation: 'halo' }
          }
        }
      }
    }
  }
  assert.equal(await resolveCommandMediaInfo(replyTextOnly, {}), null)
  assert.equal(await resolveCommandMediaInfo(null, {}), null)
})
