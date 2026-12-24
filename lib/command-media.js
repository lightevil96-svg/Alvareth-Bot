// Command media resolution: the media a command should operate on, whether
// the user replied to it (quoted media) or sent it with the command as the
// caption (direct media).
//
// Plugins used to do `let q = m.quoted ? m.quoted : m; let mime =
// (q.msg || q).mimetype` and reject the command when the serializer node had
// lost its mimetype — the same failure class fixed for .sa/.s caption media
// (lib/direct-media.js) and quoted sticker media (lib/simple.js). The raw
// inbound payload (m.rawMessage, preserved by handler.js) and the message
// cache still carry the real media node, so resolve from there instead of
// trusting serializer getters. Pure module (only imports lib/direct-media.js)
// so it can be unit-tested without node_modules; lib/simple.js re-exports
// resolveCommandMediaInfo with the real downloadContentFromMessage injected.

import { getDirectMediaInfo, downloadDirectMedia, DIRECT_MEDIA_TYPES } from './direct-media.js'

const WRAPPER_KEYS = [
    'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
    'viewOnceMessageV2Extension', 'documentWithCaptionMessage',
    'deviceSentMessage', 'editedMessage'
]

const MIME_BY_TYPE = {
    imageMessage: 'image/jpeg',
    videoMessage: 'video/mp4',
    ptvMessage: 'video/mp4',
    audioMessage: 'audio/ogg',
    stickerMessage: 'image/webp',
    lottieStickerMessage: 'image/webp',
    documentMessage: 'application/octet-stream'
}

function safeGet(getter, fallback = null) {
    try { return getter() ?? fallback } catch { return fallback }
}

function mediaInfoFromContent(content, source) {
    if (!content || typeof content !== 'object') return null
    const type = Object.keys(content).find(key => DIRECT_MEDIA_TYPES.has(key)) || ''
    const media = type ? content[type] : null
    if (!type || !media || typeof media !== 'object') return null
    const declaredMime = typeof media.mimetype === 'string' ? media.mimetype.trim().toLowerCase() : ''
    return {
        type,
        media,
        // Serializer/preview normalization can strip mimetype while keeping
        // the node; classification must not collapse to "no media".
        mime: declaredMime || MIME_BY_TYPE[type] || '',
        mimeDeclared: Boolean(declaredMime),
        caption: typeof media.caption === 'string' ? media.caption : '',
        seconds: Number.isFinite(Number(media.seconds)) ? Number(media.seconds) : 0,
        message: content,
        source
    }
}

function unwrapContent(content, depth = 0) {
    let current = content
    for (let i = 0; i < 8 && current && typeof current === 'object'; i++) {
        if (mediaInfoFromContent(current, 'quoted')) return current
        let inner = null
        for (const key of WRAPPER_KEYS) {
            const candidate = current[key]?.message
            if (candidate && typeof candidate === 'object') { inner = candidate; break }
        }
        if (!inner) return current
        current = inner
    }
    return current
}

// Find contextInfo (quotedMessage + stanzaId) anywhere in the raw payload,
// through message wrappers. The quoted preview can be a thumbnail-only node,
// so the stanzaId matters: the cached original is the better download source.
function findQuotedContext(node, depth = 0, seen = new Set()) {
    if (!node || typeof node !== 'object' || depth > 10 || seen.has(node)) return null
    seen.add(node)
    const contextInfo = node.contextInfo
    if (contextInfo && typeof contextInfo === 'object' &&
        (contextInfo.quotedMessage || contextInfo.stanzaId)) {
        return contextInfo
    }
    for (const value of Object.values(node)) {
        if (!value || typeof value !== 'object') continue
        const found = findQuotedContext(value, depth + 1, seen)
        if (found) return found
    }
    return null
}

function quotedPreviewInfo(messageInfo) {
    const source = safeGet(() => messageInfo.rawMessage?.message) ||
        safeGet(() => messageInfo.message)
    const contextInfo = findQuotedContext(source)
    const stanzaId = typeof contextInfo?.stanzaId === 'string'
        ? contextInfo.stanzaId
        : (safeGet(() => messageInfo.quoted?.id, '') || '')
    const rawQuoted = contextInfo?.quotedMessage ||
        safeGet(() => messageInfo.quoted?.messages)
    let info = null
    if (rawQuoted && typeof rawQuoted === 'object') {
        info = mediaInfoFromContent(unwrapContent(rawQuoted), 'quoted')
    }
    if (!info) {
        // Serializer fallback: m.quoted may still know its type/node even when
        // the raw payload is unavailable.
        const quoted = safeGet(() => messageInfo.quoted)
        const type = String(
            safeGet(() => quoted?.mediaType, '') ||
            safeGet(() => quoted?.mtype, '') || ''
        )
        const msg = safeGet(() => quoted?.msg)
        if (quoted && DIRECT_MEDIA_TYPES.has(type) && msg && typeof msg === 'object') {
            info = mediaInfoFromContent({ [type]: msg }, 'quoted-serializer')
        }
    }
    return { info, stanzaId }
}

async function cachedOriginalInfo(conn, stanzaId, expectedType) {
    if (!stanzaId || typeof conn?.loadMessage !== 'function') return null
    try {
        const cached = await Promise.resolve(conn.loadMessage(stanzaId))
        if (!cached || (cached.key?.id && cached.key.id !== stanzaId)) return null
        const info = getDirectMediaInfo({ rawMessage: cached }) ||
            getDirectMediaInfo(cached)
        if (!info) return null
        if (expectedType && info.type !== expectedType) return null
        return { ...info, source: 'quoted-cache' }
    } catch (error) {
        console.warn('[MEDIA] Cache media reply tidak dapat dibaca:',
            String(error?.message || error).slice(0, 200))
        return null
    }
}

function downloadTypeOf(type) {
    return String(type || '')
        .replace(/Message$/i, '')
        .replace(/^ptv$/i, 'video')
        .replace(/^lottieSticker$/i, 'sticker')
}

function asNonEmptyBuffer(value) {
    return (Buffer.isBuffer(value) || value instanceof Uint8Array) && value.length
        ? Buffer.from(value)
        : null
}

async function tryDownloadNode(info, conn, downloadContentFromMessage) {
    if (!info?.media) return null
    const downloadType = downloadTypeOf(info.type)
    if (typeof conn?.downloadM === 'function') {
        try {
            const buffer = asNonEmptyBuffer(await conn.downloadM(info.media, downloadType))
            if (buffer) return buffer
        } catch { /* fall through to the stream path */ }
    }
    if ((info.media.url || info.media.directPath) &&
        typeof downloadContentFromMessage === 'function') {
        try {
            const stream = await downloadContentFromMessage(info.media, downloadType)
            const chunks = []
            for await (const chunk of stream) chunks.push(Buffer.from(chunk))
            const buffer = Buffer.concat(chunks)
            if (buffer.length) return buffer
        } catch { /* caller tries the next candidate */ }
    }
    return null
}

/**
 * Resolve the media for a command message.
 *
 * Order: quoted (reply) media wins when the reply actually contains media —
 * that is the message the user pointed at. Otherwise the caption media of
 * this message is used, so replying to a text message while sending an image
 * with the command as caption still works. Returns null when neither exists.
 *
 * Result: { source: 'quoted'|'direct', type, mime, media, caption, seconds,
 *           download(): Promise<Buffer|null> }
 */
export async function resolveCommandMediaInfo(messageInfo, conn = messageInfo?.conn, options = {}) {
    if (!messageInfo || typeof messageInfo !== 'object') return null
    const downloadContentFromMessage = options.downloadContentFromMessage

    const { info: preview, stanzaId } = quotedPreviewInfo(messageInfo)
    const cached = await cachedOriginalInfo(conn, stanzaId, preview?.type || '')

    // Prefer the cached original upload over a possibly thumbnail-only reply
    // preview; keep the preview when the cache has nothing usable.
    const quoted = cached && (cached.media.url || cached.media.directPath || !preview)
        ? cached
        : (preview || cached)

    if (quoted) {
        const candidates = []
        const seen = new Set()
        for (const candidate of [cached, preview]) {
            if (candidate?.media && !seen.has(candidate.media)) {
                seen.add(candidate.media)
                candidates.push(candidate)
            }
        }
        return {
            ...quoted,
            source: 'quoted',
            download: async () => {
                for (const candidate of candidates) {
                    const buffer = await tryDownloadNode(candidate, conn, downloadContentFromMessage)
                    if (buffer) return buffer
                }
                const quotedDownload = safeGet(() => messageInfo.quoted?.download)
                if (typeof quotedDownload === 'function') {
                    try {
                        return asNonEmptyBuffer(await quotedDownload.call(messageInfo.quoted))
                    } catch { return null }
                }
                return null
            }
        }
    }

    const direct = getDirectMediaInfo(messageInfo)
    if (!direct) return null
    return {
        ...direct,
        source: 'direct',
        download: () => downloadDirectMedia(messageInfo, conn, { downloadContentFromMessage })
    }
}
