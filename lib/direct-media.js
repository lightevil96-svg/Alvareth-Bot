// Direct (caption) media resolution.
//
// Media sent with a command caption (".sa" on a video, ".s" on a photo) is
// NOT quoted media: there is no contextInfo.quotedMessage to read. The old
// path relied on the serializer's m.download(), which this Baileys fork can
// drop or empty out during protobuf normalization — especially for the
// owner's own messages, which arrive wrapped in deviceSentMessage. The raw
// inbound payload (m.rawMessage, preserved by handler.js) still carries the
// full media node, so resolve from there first, exactly like quoted media
// already does. Pure module (no imports) so it can be unit-tested without
// node_modules; lib/simple.js re-exports these helpers with the real
// downloadContentFromMessage injected.

export const DIRECT_MEDIA_TYPES = new Set([
    'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage',
    'stickerMessage', 'ptvMessage', 'lottieStickerMessage'
])

const WRAPPER_KEYS = [
    'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
    'viewOnceMessageV2Extension', 'documentWithCaptionMessage',
    'deviceSentMessage', 'editedMessage'
]

// Keys that must never be searched for direct media: contextInfo holds the
// QUOTED message (a different message), and the others are metadata.
const SKIP_KEYS = new Set([
    'contextInfo', 'messageContextInfo', 'senderKeyDistributionMessage',
    'quotedMessage'
])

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
        // Serializer normalization can strip mimetype while keeping the node;
        // classification must not collapse to "unknown" for a caption video.
        mime: declaredMime || MIME_BY_TYPE[type] || '',
        mimeDeclared: Boolean(declaredMime),
        caption: typeof media.caption === 'string' ? media.caption : '',
        seconds: Number.isFinite(Number(media.seconds)) ? Number(media.seconds) : 0,
        message: content,
        source
    }
}

// Recursively find a direct media node, unwrapping message containers.
// Never descends into contextInfo, so quoted media is not mistaken for the
// caption media of the current message.
function findDirectMediaContent(node, source, depth = 0, seen = new Set()) {
    if (!node || typeof node !== 'object' || depth > 10 || seen.has(node)) return null
    seen.add(node)

    const direct = mediaInfoFromContent(node, source)
    if (direct) return direct

    for (const key of WRAPPER_KEYS) {
        const inner = node[key]?.message
        if (inner && typeof inner === 'object') {
            const found = findDirectMediaContent(inner, source, depth + 1, seen)
            if (found) return found
        }
    }
    for (const [key, value] of Object.entries(node)) {
        if (SKIP_KEYS.has(key) || !value || typeof value !== 'object') continue
        const nested = value.message
        if (nested && typeof nested === 'object') {
            const found = findDirectMediaContent(nested, source, depth + 1, seen)
            if (found) return found
        }
    }
    return null
}

function infoFromMessageLike(messageLike, source) {
    if (!messageLike || typeof messageLike !== 'object') return null
    const content = messageLike.message && typeof messageLike.message === 'object'
        ? messageLike.message
        : messageLike
    return findDirectMediaContent(content, source)
}

/**
 * Normalized info for the media attached to THIS message (caption media),
 * read from the raw payload first. Returns null for text/reply-only
 * messages — quoted media is deliberately not reported here.
 */
export function getDirectMediaInfo(messageInfo) {
    if (!messageInfo || typeof messageInfo !== 'object') return null
    return infoFromMessageLike(safeGet(() => messageInfo.rawMessage), 'raw') ||
        infoFromMessageLike(messageInfo, 'message') ||
        serializerMediaInfo(messageInfo)
}

function serializerMediaInfo(messageInfo) {
    const mediaMessage = safeGet(() => messageInfo.mediaMessage)
    const fromMediaMessage = findDirectMediaContent(mediaMessage, 'serializer')
    if (fromMediaMessage) return fromMediaMessage

    const msg = safeGet(() => messageInfo.msg)
    const type = String(
        safeGet(() => messageInfo.mediaType, '') ||
        safeGet(() => messageInfo.mtype, '') || ''
    )
    if (msg && typeof msg === 'object' && DIRECT_MEDIA_TYPES.has(type)) {
        return mediaInfoFromContent({ [type]: msg }, 'serializer')
    }
    return null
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

function candidateDiagnostic(info, stage, error) {
    // Safe diagnostics only: presence flags, never url/directPath/mediaKey
    // values, numbers, or JIDs.
    return JSON.stringify({
        stage,
        type: info?.type || null,
        source: info?.source || null,
        hasUrl: Boolean(info?.media?.url),
        hasDirectPath: Boolean(info?.media?.directPath),
        hasMediaKey: Boolean(info?.media?.mediaKey),
        mimeDeclared: Boolean(info?.mimeDeclared),
        error: error ? String(error?.message || error).replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]').slice(0, 200) : null
    })
}

async function tryDownloadCandidate(info, conn, downloadContentFromMessage) {
    if (!info?.media) return null
    const downloadType = downloadTypeOf(info.type)
    let lastError = null

    if (typeof conn?.downloadM === 'function') {
        try {
            const buffer = asNonEmptyBuffer(await conn.downloadM(info.media, downloadType))
            if (buffer) return buffer
        } catch (error) { lastError = error }
    }
    // downloadContentFromMessage destructures its first argument and needs a
    // routable node; without url/directPath it can only throw.
    if ((info.media.url || info.media.directPath) &&
        typeof downloadContentFromMessage === 'function') {
        try {
            const stream = await downloadContentFromMessage(info.media, downloadType)
            const chunks = []
            for await (const chunk of stream) chunks.push(Buffer.from(chunk))
            const buffer = Buffer.concat(chunks)
            if (buffer.length) return buffer
        } catch (error) { lastError = error }
    }
    // Nodes without url/directPath are an expected fallback step (cache /
    // refresh may still succeed); only log routable candidates that failed.
    if (lastError || info.media.url || info.media.directPath) {
        console.warn('[MEDIA] Kandidat media langsung gagal:', candidateDiagnostic(info, 'candidate', lastError))
    }
    return null
}

/**
 * Download the media attached to THIS message (caption media).
 *
 * Candidate order: raw payload node -> cached original (conn.loadMessage by
 * message id) -> serializer node -> m.download() (skipped when it is the
 * shared prototype implementation, which delegates back here) -> one
 * conn.updateMediaMessage() refresh for expired media URLs.
 * Returns a non-empty Buffer, or null when every candidate fails.
 */
export async function downloadDirectMedia(messageInfo, conn = messageInfo?.conn, options = {}) {
    if (!messageInfo || typeof messageInfo !== 'object') return null
    const downloadContentFromMessage = options.downloadContentFromMessage
    const candidates = []
    const seenMedia = new Set()
    const addCandidate = info => {
        if (!info?.media || seenMedia.has(info.media)) return
        seenMedia.add(info.media)
        candidates.push(info)
    }

    addCandidate(infoFromMessageLike(safeGet(() => messageInfo.rawMessage), 'raw'))

    const messageId = safeGet(() => messageInfo.key?.id, '') || safeGet(() => messageInfo.id, '')
    if (messageId && typeof conn?.loadMessage === 'function') {
        try {
            const cached = await Promise.resolve(conn.loadMessage(messageId))
            if (cached && (!cached.key?.id || cached.key.id === messageId)) {
                const cachedInfo = infoFromMessageLike(cached, 'cache') ||
                    infoFromMessageLike(safeGet(() => cached.rawMessage), 'cache')
                // Only accept the cache entry when it is the same kind of
                // media; a mismatched entry belongs to another message.
                if (cachedInfo && (!candidates[0] || cachedInfo.type === candidates[0].type)) {
                    addCandidate(cachedInfo)
                }
            }
        } catch (error) {
            console.warn('[MEDIA] Cache media langsung tidak dapat dibaca:',
                String(error?.message || error).slice(0, 200))
        }
    }

    addCandidate(infoFromMessageLike(messageInfo, 'message'))
    addCandidate(serializerMediaInfo(messageInfo))

    for (const candidate of candidates) {
        const buffer = await tryDownloadCandidate(candidate, conn, downloadContentFromMessage)
        if (buffer) return buffer
    }

    // Serializer/custom download as a late fallback. The shared prototype
    // implementation is tagged and delegates to this helper, so calling it
    // here would recurse; custom implementations are still honored.
    const ownDownload = safeGet(() => messageInfo.download)
    if (typeof ownDownload === 'function' && !ownDownload.__alvarethDirectDownload) {
        try {
            const buffer = asNonEmptyBuffer(await ownDownload.call(messageInfo))
            if (buffer) return buffer
        } catch (error) {
            console.warn('[MEDIA] m.download() media langsung gagal:',
                String(error?.message || error).slice(0, 200))
        }
    }

    // Expired media URL: ask WhatsApp for a fresh node once, then retry.
    if (typeof conn?.updateMediaMessage === 'function') {
        const refreshTarget = safeGet(() => messageInfo.rawMessage)?.key
            ? messageInfo.rawMessage
            : messageInfo
        try {
            const refreshed = await conn.updateMediaMessage(refreshTarget)
            const refreshedInfo = infoFromMessageLike(refreshed, 'refresh') ||
                infoFromMessageLike(safeGet(() => refreshed?.rawMessage), 'refresh') ||
                // updateMediaMessage may mutate the original node in place.
                infoFromMessageLike(safeGet(() => messageInfo.rawMessage), 'refresh') ||
                infoFromMessageLike(messageInfo, 'refresh')
            if (refreshedInfo && !seenMedia.has(refreshedInfo.media)) {
                const buffer = await tryDownloadCandidate(refreshedInfo, conn, downloadContentFromMessage)
                if (buffer) return buffer
            } else if (refreshedInfo) {
                // Same node object, possibly with a refreshed url/directPath.
                const buffer = await tryDownloadCandidate(
                    { ...refreshedInfo, source: 'refresh' }, conn, downloadContentFromMessage)
                if (buffer) return buffer
            }
        } catch (error) {
            console.warn('[MEDIA] Refresh media langsung gagal:',
                candidateDiagnostic(candidates[0], 'refresh', error))
        }
    }

    if (candidates.length) {
        console.warn('[MEDIA] Semua kandidat media langsung gagal:',
            candidateDiagnostic(candidates[0], 'exhausted', null))
    }
    return null
}
