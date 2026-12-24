import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  startJob, updateJob, finishJob, failJob, waitingJob, getJob, listJobs,
  bindJobToMessage, setProgressForMessage, createProgressHandle,
  runWithJobContext, setCurrentJobRange, reportCurrentJobFraction,
  resetProgressOnStartup, flushProgress, withJob, progressFilePath
} from '../lib/progress.js'

let counter = 0
function freshDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alvareth-progress-' + (counter++) + '-'))
  process.env.ALVARETH_DATA_DIR = dir
  return dir
}
function readFile() {
  flushProgress()
  return JSON.parse(fs.readFileSync(progressFilePath(), 'utf8'))
}

test('start/update/finish menulis format kontrak panel', () => {
  freshDir()
  const id = startJob({
    feature: 'downloader', command: 'tt', title: 'TikTok Downloader',
    chatType: 'group', stage: 'Mengambil info TikTok', percent: 10
  })
  assert.ok(id)
  updateJob(id, { stage: 'Mengunduh video', percent: 42.6 })
  let data = readFile()
  assert.equal(data.version, 1)
  assert.equal(typeof data.updatedAt, 'number')
  assert.equal(data.jobs.length, 1)
  const job = data.jobs[0]
  assert.deepEqual(
    Object.keys(job).sort(),
    ['chatType', 'command', 'feature', 'finishedAt', 'id', 'message', 'percent', 'stage', 'startedAt', 'status', 'title', 'updatedAt'].sort()
  )
  assert.equal(job.status, 'running')
  assert.equal(job.percent, 43)
  assert.equal(job.chatType, 'group')
  assert.equal(job.finishedAt, null)

  finishJob(id, 'Selesai.')
  data = readFile()
  assert.equal(data.jobs[0].status, 'done')
  assert.equal(data.jobs[0].percent, 100)
  assert.equal(data.jobs[0].stage, 'Selesai')
  assert.ok(data.jobs[0].finishedAt >= data.jobs[0].startedAt)
})

test('persen di-clamp, tidak mundur, dan teks disanitasi dari JID/nomor/URL', () => {
  freshDir()
  const id = startJob({
    feature: 'sticker', command: 'sa',
    title: 'Stiker Audio untuk 6281200000000@s.whatsapp.net',
    stage: 'Mengunduh https://contoh.invalid/video.mp4?token=rahasia',
    percent: 250
  })
  assert.equal(getJob(id).percent, 100)
  updateJob(id, { percent: 20, message: 'grup 120363000000000000@g.us nomor +62 812-0000-0000' })
  const job = getJob(id)
  assert.equal(job.percent, 100, 'persen tidak boleh mundur')
  const raw = JSON.stringify(readFile())
  assert.ok(!raw.includes('@s.whatsapp.net'))
  assert.ok(!raw.includes('@g.us'))
  assert.ok(!raw.includes('contoh.invalid'))
  assert.ok(!raw.includes('812-0000'))
  failJob(id, 'Gagal di https://contoh.invalid/x')
  assert.equal(getJob(id).status, 'error')
  assert.ok(!JSON.stringify(readFile()).includes('contoh.invalid'))
})

test('waiting menutup job sebagai done menunggu pilihan user', () => {
  freshDir()
  const id = startJob({ feature: 'downloader', command: 'tt', title: 'TikTok Downloader', percent: 60 })
  waitingJob(id)
  const job = getJob(id)
  assert.equal(job.status, 'done')
  assert.equal(job.percent, 100)
  assert.equal(job.stage, 'Menunggu pilihan user')
  assert.equal(job.message, 'Menunggu pilihan user')
})

test('maksimal 40 job, terbaru dulu', () => {
  freshDir()
  let lastId = null
  for (let i = 0; i < 45; i++) {
    lastId = startJob({ feature: 'fun', command: 'tes' + i, title: 'Tes ' + i })
    finishJob(lastId)
  }
  const jobs = listJobs()
  assert.equal(jobs.length, 40)
  assert.equal(jobs[0].id, lastId)
  assert.equal(readFile().jobs.length, 40)
})

test('job running basi ditandai terputus saat job baru mulai', () => {
  const dir = freshDir()
  const old = Date.now() - 31 * 60 * 1000
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    version: 1,
    updatedAt: old,
    jobs: [{
      id: 'job-lama', feature: 'downloader', command: 'tt', title: 'TikTok Downloader',
      stage: 'Mengunduh video', percent: 40, status: 'running', message: '',
      chatType: 'private', startedAt: old, updatedAt: old, finishedAt: null
    }]
  }))
  startJob({ feature: 'sticker', command: 's', title: 'Stiker (.s)' })
  const stale = getJob('job-lama')
  assert.equal(stale.status, 'error')
  assert.equal(stale.stage, 'Terputus')
  assert.ok(stale.finishedAt)
})

test('resetProgressOnStartup menutup job running sisa restart', () => {
  const dir = freshDir()
  const now = Date.now()
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    version: 1,
    updatedAt: now,
    jobs: [{
      id: 'job-restart', feature: 'sticker', command: 'sa', title: 'Stiker Audio (.sa)',
      stage: 'Mengonversi ke stiker', percent: 70, status: 'running', message: '',
      chatType: 'group', startedAt: now, updatedAt: now, finishedAt: null
    }]
  }))
  resetProgressOnStartup()
  const job = getJob('job-restart')
  assert.equal(job.status, 'error')
  assert.match(job.message, /restart/)
  assert.equal(readFile().jobs[0].status, 'error')
})

test('update lewat pemetaan pesan dan handle progress bekerja', () => {
  freshDir()
  const id = startJob({ feature: 'sticker', command: 'sa', title: 'Stiker Audio (.sa)', percent: 5 })
  const m = { chat: 'grup-dummy', sender: 'pengirim-dummy', key: { id: 'PESAN1' } }
  bindJobToMessage(m, id)
  // Objek pesan berbeda dengan kunci sama (mis. hasil serialisasi ulang).
  const m2 = { chat: 'grup-dummy', sender: 'pengirim-dummy', key: { id: 'PESAN1' } }
  assert.equal(setProgressForMessage(m2, { stage: 'Mengunduh media', percent: 20 }), true)
  assert.equal(getJob(id).percent, 20)
  const progress = createProgressHandle(id)
  progress.update('Menyiapkan audio', 45)
  progress.setTitle('Stiker Audio (.sa)')
  assert.equal(getJob(id).stage, 'Menyiapkan audio')
  assert.equal(getJob(id).percent, 45)
  progress.finish('Stiker audio terkirim.')
  assert.equal(getJob(id).status, 'done')
  // File tidak memuat kunci internal pesan.
  assert.ok(!JSON.stringify(readFile()).includes('PESAN1'))
})

test('fraksi unduhan/render terpetakan ke rentang tahap', async () => {
  freshDir()
  const id = startJob({ feature: 'downloader', command: 'tt', title: 'TikTok Downloader', percent: 10 })
  await runWithJobContext(id, async () => {
    setCurrentJobRange(20, 60, 'Mengunduh video')
    reportCurrentJobFraction(0.5, 'Mengunduh video')
    assert.equal(getJob(id).percent, 40)
    setCurrentJobRange(65, 85, 'Render ulang MP4')
    reportCurrentJobFraction(0.5, 'Render ulang MP4')
    assert.equal(getJob(id).percent, 75)
    assert.equal(getJob(id).stage, 'Render ulang MP4')
  })
  finishJob(id)
})

test('withJob mencatat selesai dan gagal, error diteruskan', async () => {
  freshDir()
  const result = await withJob(
    { feature: 'tools', command: 'tes', title: 'Tes' },
    async progress => { progress.update('Bekerja', 50); return 'ok' }
  )
  assert.equal(result, 'ok')
  assert.equal(listJobs()[0].status, 'done')
  await assert.rejects(
    withJob({ feature: 'tools', command: 'tes', title: 'Tes' }, async () => { throw new Error('meledak') }),
    /meledak/
  )
  assert.equal(listJobs()[0].status, 'error')
  assert.match(listJobs()[0].message, /meledak/)
})

test('error tulis file tidak throw dan tidak menggagalkan fitur', () => {
  const dir = freshDir()
  const fileAsDir = path.join(dir, 'bukan-folder')
  fs.writeFileSync(fileAsDir, 'x')
  process.env.ALVARETH_DATA_DIR = fileAsDir
  let id = null
  assert.doesNotThrow(() => { id = startJob({ feature: 'fun', command: 'tes', title: 'Tes' }) })
  assert.ok(id)
  assert.doesNotThrow(() => updateJob(id, { stage: 'Tetap jalan', percent: 50 }))
  assert.doesNotThrow(() => finishJob(id))
  assert.equal(getJob(id).status, 'done')
})
