// Build a self-contained release tarball for the DSH adapter.
//
// The development checkout imports core through ../../core/src. The released
// package keeps everything under one npm-style root: adapter sources live in
// src/ and core is copied to core/src/, with only those relative imports
// rewritten in the staged copy. No dependency install or build tool is needed.

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_NAME = 'dsh-memory-summary'

function slash(value) {
  return value.split(path.sep).join('/')
}

function walkFiles(root, relative = '') {
  const directory = path.join(root, relative)
  const output = []
  for (const name of readdirSync(directory).sort()) {
    const child = relative ? path.join(relative, name) : name
    const full = path.join(root, child)
    if (statSync(full).isDirectory()) output.push(...walkFiles(root, child))
    else output.push(slash(child))
  }
  return output
}

function requiredString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`manifest: missing ${label}`)
  return value
}

/**
 * Collect the staged file map and the staged package.json for a release.
 * Exported for tests so the packed contents can be inspected without touching
 * the workspace release directory.
 */
export function collectReleaseFiles(root = PROJECT_ROOT) {
  const adapter = path.join(root, 'packages', 'adapter-dsh')
  const coreSource = path.join(root, 'packages', 'core', 'src')
  const sourcePackage = JSON.parse(readFileSync(path.join(adapter, 'package.json'), 'utf8'))
  if (sourcePackage.name !== PACKAGE_NAME) throw new Error(`unexpected package name: ${sourcePackage.name}`)
  requiredString(sourcePackage.version, 'version')
  const stagedPackage = {
    ...sourcePackage,
    files: [...new Set([...(sourcePackage.files ?? []), 'core/src'])],
  }
  const files = new Map()
  const put = (relative, data) => {
    const key = slash(relative)
    if (key.startsWith('/') || key.split('/').includes('..')) throw new Error(`unsafe release path: ${key}`)
    if (files.has(key)) throw new Error(`duplicate release path: ${key}`)
    files.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'))
  }
  put('package.json', `${JSON.stringify(stagedPackage, null, 2)}\n`)
  for (const name of ['client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE']) {
    put(name, readFileSync(path.join(adapter, name)))
  }
  for (const language of ['zh', 'en']) {
    put(`locale/${language}.json`, readFileSync(path.join(adapter, 'locale', `${language}.json`)))
  }
  let rewritten = 0
  for (const name of walkFiles(path.join(adapter, 'src'))) {
    const original = readFileSync(path.join(adapter, 'src', name), 'utf8')
    let staged = original.replaceAll("from '../../core/src/", "from '../core/src/")
    rewritten += (original.match(/from '\.\.\/\.\.\/core\/src\//g) ?? []).length
    if (/from '\.\.\/\.\.\/(?:core|src)\//.test(staged)) {
      throw new Error(`unrewritten monorepo import in src/${name}`)
    }
    put(`src/${name}`, staged)
  }
  if (rewritten === 0) throw new Error('no core imports rewritten; the layout may have changed')
  for (const name of walkFiles(coreSource)) put(`core/src/${name}`, readFileSync(path.join(coreSource, name)))
  return { pkg: stagedPackage, files, rewritten }
}

function validateMetadata(files, pkg) {
  requiredString(pkg.description, 'description')
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) throw new Error(`invalid version: ${pkg.version}`)
  const required = [
    'package.json', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE',
    'locale/en.json', 'locale/zh.json', 'src/index.js', 'core/src/index.js',
  ]
  for (const name of required) if (!files.has(name)) throw new Error(`release is missing ${name}`)
  if (!pkg.exports || pkg.exports['./client'] !== './client.js') throw new Error('manifest must export ./client')
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpath.includes('*')) {
      const pattern = new RegExp(`^${subpath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.+')}$`)
      const prefix = target.replace(/^\.\//, '').split('*')[0]
      if (![...files.keys()].some((name) => name.startsWith(prefix) && pattern.test(`./${name}`))) {
        throw new Error(`export ${subpath} matches no release file`)
      }
    } else if (typeof target === 'string' && !files.has(target.replace(/^\.\//, ''))) {
      throw new Error(`export ${subpath} points to missing ${target}`)
    }
  }
  const icon = files.get('icon.svg').toString('utf8')
  if (files.get('icon.svg').length > 256 * 1024) throw new Error('icon exceeds 256 KiB')
  if (!/^<svg\b/.test(icon.trim()) || !/<\/svg>\s*$/.test(icon.trim())) throw new Error('icon is not a complete SVG')
  for (const forbidden of ['<script', '<style', '<image', '<foreignObject', '<text', 'onload=', 'onclick=']) {
    if (icon.includes(forbidden)) throw new Error(`icon contains forbidden markup: ${forbidden}`)
  }
  const titles = new Set()
  for (const language of ['zh', 'en']) {
    const locale = JSON.parse(files.get(`locale/${language}.json`).toString('utf8'))
    const title = requiredString(locale?.meta?.title, `${language}.meta.title`)
    requiredString(locale?.meta?.description, `${language}.meta.description`)
    titles.add(title)
    for (const value of [locale.meta.title, locale.meta.description]) {
      if (/[<>]/.test(value)) throw new Error(`locale ${language} metadata must be plain text`)
    }
  }
  if (titles.size !== 2) throw new Error('zh/en display titles should be localized')
  const adapterIndex = files.get('src/index.js').toString('utf8')
  if (!adapterIndex.includes("from '../core/src/index.js'")) throw new Error('staged adapter entry does not resolve bundled core')
  if (files.get('src/index.js').toString('utf8').includes('../../core/')) throw new Error('staged adapter still escapes package root')
}

function octal(value, length) {
  const text = value.toString(8)
  if (text.length > length - 1) throw new Error(`tar field overflow: ${value}`)
  return text.padStart(length - 1, '0') + '\0'
}

function tarHeader(name, size, mtime) {
  const bytes = Buffer.byteLength(name)
  if (bytes > 100) throw new Error(`tar path too long for ustar name field: ${name}`)
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(octal(0o644, 8), 100, 8, 'ascii')
  header.write(octal(0, 8), 108, 8, 'ascii')
  header.write(octal(0, 8), 116, 8, 'ascii')
  header.write(octal(size, 12), 124, 12, 'ascii')
  header.write(octal(mtime, 12), 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

export function createTarGz(files, { rootName = PACKAGE_NAME, mtime = 0 } = {}) {
  if (!Number.isInteger(mtime) || mtime < 0) throw new Error('mtime must be a non-negative integer')
  const parts = []
  for (const relative of [...files.keys()].sort()) {
    const data = files.get(relative)
    parts.push(tarHeader(`${rootName}/${relative}`, data.length, mtime))
    parts.push(data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) parts.push(Buffer.alloc(padding))
  }
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts), { level: 9 })
}

/**
 * Build the tarball and its checksum sidecar. Returns paths and content proof.
 */
export function buildRelease({ root = PROJECT_ROOT, outDir = path.join(root, 'release'), mtime = 0 } = {}) {
  const { pkg, files, rewritten } = collectReleaseFiles(root)
  validateMetadata(files, pkg)
  const archive = createTarGz(files, { mtime })
  const fileName = `${PACKAGE_NAME}-${pkg.version}.tgz`
  const sha256 = createHash('sha256').update(archive).digest('hex')
  mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, fileName)
  const checksumFile = `${file}.sha256`
  writeFileSync(file, archive)
  writeFileSync(checksumFile, `${sha256}  ${fileName}\n`, 'utf8')
  return {
    file,
    checksumFile,
    sha256,
    bytes: archive.length,
    name: pkg.name,
    version: pkg.version,
    rewrittenImports: rewritten,
    packageJson: pkg,
    files: [...files.keys()].sort(),
  }
}

function main(argv = process.argv.slice(2)) {
  let outDir
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--out' && argv[index + 1]) {
      outDir = path.resolve(argv[index + 1])
      index += 1
    } else if (argv[index] === '--help' || argv[index] === '-h') {
      console.log('用法: node tools/release/pack.mjs [--out <输出目录>]')
      return 0
    } else {
      console.error(`未知参数: ${argv[index]}`)
      return 2
    }
  }
  const mtime = Number(process.env.SOURCE_DATE_EPOCH ?? 0)
  const result = buildRelease({ ...(outDir ? { outDir } : {}), mtime })
  console.log(`发布包: ${result.file}`)
  console.log(`版本: ${result.version}  大小: ${result.bytes} 字节  文件数: ${result.files.length}`)
  console.log(`改写 core 导入: ${result.rewrittenImports} 处`)
  console.log(`SHA-256: ${result.sha256}`)
  console.log(`校验文件: ${result.checksumFile}`)
  return 0
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`打包失败: ${error?.message ?? error}`)
    process.exitCode = 1
  }
}
