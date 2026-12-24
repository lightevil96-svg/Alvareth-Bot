import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const handler = readFileSync(new URL('../handler.js', import.meta.url), 'utf8')
const menu = readFileSync(new URL('../plugins/main/menu.js', import.meta.url), 'utf8')

test('handler memakai cache metadata grup, bukan fetch tiap pesan', () => {
  assert.match(handler, /const cachedMetadata = this\.chats\?\.\[m\.chat\]\?\.metadata/)
  assert.match(handler, /delay\(5000\)/)
  assert.doesNotMatch(handler, /const groupMetadata = m\.isGroup \? await conn\.groupMetadata/)
})

test('audio menu tidak memblokir selesainya perintah menu', () => {
  assert.equal((menu.match(/void playSound\(\)/g) || []).length, 2)
  assert.doesNotMatch(menu, /await playSound\(\)/)
})
