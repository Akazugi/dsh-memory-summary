import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { buildRelease, collectReleaseFiles } from '../../../tools/release/pack.mjs'

const adapterRoot = new URL('..', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('package.json', adapterRoot), 'utf8'))
const zh = JSON.parse(await readFile(new URL('locale/zh.json', adapterRoot), 'utf8'))
const en = JSON.parse(await readFile(new URL('locale/en.json', adapterRoot), 'utf8'))
const icon = await readFile(new URL('icon.svg', adapterRoot), 'utf8')

test('package manifest exposes localized metadata, icon, and release resources', () => {
  assert.equal(manifest.name, 'dsh-memory-summary')
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(manifest.private, true, 'accidental npm publish stays blocked')
  for (const subpath of ['./client', './icon', './locale/*.json', './cordis.patch.yml', './package.json']) {
    assert.ok(manifest.exports[subpath], `missing export ${subpath}`)
  }
  assert.equal(manifest.exports['./icon'], './icon.svg')
  for (const entry of ['src', 'client.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(entry), `manifest files omits ${entry}`)
  }
  assert.equal(zh.meta.title, '记忆摘要')
  assert.equal(en.meta.title, 'Memory digest')
  assert.ok(zh.meta.description.length > 30)
  assert.ok(en.meta.description.length > 30)
  assert.notEqual(zh.meta.description, en.meta.description)
  assert.equal('meta' in zh && 'detail' in zh.meta, false, 'README is the intentional detail fallback')
  assert.ok(Buffer.byteLength(icon) <= 256 * 1024)
  assert.match(icon, /^<svg\b[^>]*width="36"[^>]*height="36"[^>]*viewBox="0 0 36 36"/)
  for (const forbidden of ['<script', '<style', '<image', '<foreignObject', '<text', 'onload=', 'onclick=', 'href=']) {
    assert.equal(icon.includes(forbidden), false, `icon must not contain ${forbidden}`)
  }
})

function readTar(buffer) {
  const entries = new Map()
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8)
    assert.equal(header.subarray(156, 157).toString('ascii'), '0', 'only regular files are packed')
    assert.equal(header.subarray(257, 262).toString('ascii'), 'ustar')
    const body = buffer.subarray(offset + 512, offset + 512 + size)
    entries.set(name, Buffer.from(body))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

test('release archive is self-contained, rewrites only bundled core imports, and is reproducible', async (t) => {
  const firstTemp = await mkdtemp(path.join(tmpdir(), 'memory-summary-pack-a-'))
  const secondTemp = await mkdtemp(path.join(tmpdir(), 'memory-summary-pack-b-'))
  t.after(async () => {
    await rm(firstTemp, { recursive: true, force: true })
    await rm(secondTemp, { recursive: true, force: true })
  })
  const first = buildRelease({ outDir: firstTemp })
  const second = buildRelease({ outDir: secondTemp })
  assert.equal(first.sha256, second.sha256, 'same inputs produce a byte-identical archive')
  assert.equal(first.file, path.join(firstTemp, `dsh-memory-summary-${manifest.version}.tgz`))
  const archive = await readFile(first.file)
  assert.equal(createHash('sha256').update(archive).digest('hex'), first.sha256)
  assert.equal(await readFile(first.checksumFile, 'utf8'), `${first.sha256}  dsh-memory-summary-${manifest.version}.tgz\n`)
  const entries = readTar(gunzipSync(archive))
  const prefix = `${manifest.name}/`
  assert.deepEqual([...entries.keys()].sort(), first.files.map((name) => prefix + name).sort())
  for (const name of entries.keys()) {
    assert.ok(name.startsWith(prefix))
    assert.equal(name.includes('node_modules'), false)
    assert.equal(name.endsWith('.test.mjs'), false)
  }
  assert.ok(entries.has(`${prefix}client.js`))
  assert.ok(entries.has(`${prefix}icon.svg`))
  assert.ok(entries.has(`${prefix}locale/zh.json`))
  assert.ok(entries.has(`${prefix}locale/en.json`))
  assert.ok(entries.has(`${prefix}core/src/index.js`))
  assert.ok(entries.has(`${prefix}core/src/prompt.js`))
  assert.ok(entries.has(`${prefix}core/src/digest.js`))
  const staged = JSON.parse(entries.get(`${prefix}package.json`).toString('utf8'))
  assert.equal(staged.version, manifest.version)
  assert.ok(staged.files.includes('core/src'))
  const runtime = entries.get(`${prefix}src/runtime.js`).toString('utf8')
  assert.ok(runtime.includes("from '../core/src/index.js'"))
  assert.equal(runtime.includes("from '../../core/src/"), false)
  assert.equal(runtime.includes('../../core/'), false)
  for (const js of [...entries.keys()].filter((name) => /\/src\/.*\.js$/.test(name))) {
    const source = entries.get(js).toString('utf8')
    assert.equal(source.includes('../../core/'), false, `${js} must not escape the package root`)
    assert.equal(source.includes('../../src/'), false, `${js} must not reference adapter-internal monorepo paths`)
  }
  const { rewritten } = collectReleaseFiles()
  assert.equal(rewritten, 4, 'index, runtime, store and hub-source each import bundled core')
})
