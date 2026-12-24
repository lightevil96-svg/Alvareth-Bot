// Keputusan durasi video untuk stiker animasi.
//
// Video lebih panjang dari batas TIDAK ditolak: sticker-engine sudah
// memotongnya dengan ffmpeg `-t maxSeconds`, jadi yang dipakai adalah
// potongan pertama. Fungsi murni ini dipisah agar bisa dites tanpa
// mengimpor engine (yang menarik dependency berat).
export function planStickerVideo(seconds, maxSeconds) {
  const duration = Number(seconds)
  const max = Number(maxSeconds)
  const hasDuration = Number.isFinite(duration) && duration > 0
  const hasMax = Number.isFinite(max) && max > 0
  return {
    reject: false,
    originalSeconds: hasDuration ? duration : 0,
    trimSeconds: hasDuration && hasMax && duration > max ? max : null
  }
}
