'use strict'
/**
 * 게시자 서명으로 확인하는 앱 안 업데이트의 공용 부분 (Ed25519 서명 목록 방식, Electron 앱용).
 *
 * 이 파일 하나가 Electron 앱마다 같은 바이트다. 파이썬 앱(창분할·매크로·곡분석)의 publisher_update.py 와 같은 목록 형식·같은 검사를 쓴다.
 * 앱마다 다른 값(제품 이름·저장소·파일 이름·공개키)은 앱의 update-product.json 한 곳에만 둔다. 새 라이브러리 없이 Node 기본 crypto 만 쓴다.
 *
 * 앱이 하는 일은 여기까지다:
 *   서명된 목록 확인 → 설치 파일 받기 → 크기·SHA256·버전·앱 이름 확인 → (앱이 설정 저장) → 확인한 설치 파일 실행 → 앱 종료.
 * 파일 교체와 앱 다시 켜기는 설치 프로그램(NSIS)이 한다. 설치가 중간에 실패해도 앱이 따로 복사하거나 되돌리지 않는다.
 *
 * 무엇을 믿는가
 *   - 앱 안에 박아 둔 Ed25519 공개키로 서명한 목록만 믿는다(제품·버전·발급·만료·크기·SHA256·소스 커밋). 공개키가 비어 있으면 아무것도 믿지 않고
 *     앱은 다운로드 페이지를 여는 방식으로 남는다.
 *   - 받는 주소는 코드가 정한 공식 GitHub 주소 하나뿐이다(목록은 주소를 담지 않는다). 파일 이름은 고정이다. 주소를 바꿔 주는 응답(리다이렉트)도
 *     매번 공식 호스트인지 본다. 화면(renderer)은 주소도 파일 경로도 다루지 않는다.
 *   - 안내한 버전과 서명된 버전이 같아야 받는다. 이미 본 서명 버전보다 낮은 목록은 거부한다(되돌리기 거부).
 *   - 파이썬판과 달리 Node 는 파일을 쓰기 금지로 열어 둘 수 없어서, 실행 직전에 서명·크기·SHA256 을 다시 확인하고 바로 실행한다.
 *   - 목록은 서명 도구가 낸 그대로의 한 줄 형식(canonical)이어야 한다. 줄바꿈이나 순서가 다른 목록·중복 항목은 읽을 수 없는 목록으로 거부한다.
 */
const nodeCrypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const https = require('node:https')
const path = require('node:path')
const { spawn } = require('node:child_process')

const MANIFEST_LIMIT = 16384
const MIN_SIZE = 5 * 1024 * 1024
const MAX_SIZE = 400 * 1024 * 1024
const MAX_LIFETIME = 366 * 86400
const DOWNLOAD_SECONDS = 600
const SPACE_MARGIN = 64 * 1024 * 1024
const INSTALL_GROWTH = 4 // 새 버전은 지금 설치된 크기보다 1/4 더 클 수 있다고 보고 남긴다
const INSTALLED_SCAN_LIMIT = 200000
const LAUNCH_CONFIRM_MS = 2000
const OFFICIAL_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

const FRIENDLY = {
  no_key: '이 버전은 앱 안 업데이트를 쓰지 않아요.',
  not_installed: '설치판이 아니라서 앱 안에서 바꿀 수 없어요.',
  busy: '지금 하는 일이 끝난 뒤에 업데이트해 주세요.',
  offline: '인터넷에 연결하지 못했어요.',
  no_channel: '자동 업데이트 파일이 아직 준비되지 않았어요.',
  bad_signature: '업데이트 파일의 서명을 확인하지 못해 쓰지 않았어요.',
  expired: '앱 안 업데이트 기간이 지났어요.',
  not_newer: '이미 가장 새 버전이에요.',
  not_ready: '새 버전 파일을 아직 준비하는 중이에요. 잠시 뒤에 다시 해 보거나 다운로드 페이지에서 받아 주세요.',
  changed: '그사이 새 버전 안내가 바뀌었어요. 새 안내를 다시 불러와요.',
  replay: '더 낮은 버전의 업데이트 정보라서 쓰지 않았어요.',
  bad_manifest: '업데이트 정보를 읽지 못했어요.',
  bad_size: '업데이트 파일의 크기가 달라서 쓰지 않았어요.',
  bad_digest: '받은 파일이 공식 파일과 달라서 쓰지 않았어요.',
  bad_file: '받은 파일을 확인하지 못해 쓰지 않았어요.',
  official_url: '공식 주소가 아니라서 받지 않았어요.',
  cancelled: '업데이트를 취소했어요.',
  timeout: '내려받는 데 너무 오래 걸려 멈췄어요.',
  disk_full: '저장 공간이 부족해요.',
  unsafe_install: '업데이트 폴더를 안전하게 확인하지 못했어요.',
  save_failed: '설정을 저장하지 못해서 업데이트를 멈췄어요. 앱은 그대로 켜 두었어요.',
  launch: '설치 프로그램을 시작하지 못했어요.',
  install_blocked: '기존 설치 폴더의 파일을 보호하기 위해 자동 업데이트를 멈췄어요. 설치 폴더의 링크나 충돌 파일을 정리하고, %LOCALAPPDATA%\\SsakKimchi\\InstallBackup 의 해당 폴더에 restore.cmd 가 있으면 먼저 실행해 복구한 뒤 다시 시도해 주세요. 기존 제거 프로그램은 직접 실행하지 마세요.',
  unknown: '업데이트를 마치지 못했어요.'
}

class UpdateError extends Error {
  constructor(code, detail = '') {
    super(detail || code)
    this.name = 'UpdateError'
    this.code = Object.hasOwn(FRIENDLY, code) ? code : 'unknown'
    this.detail = detail
    this.short = null // 저장 공간이 모자랄 때 { drive, bytes }
  }

  get friendly() {
    if (this.short) return `${FRIENDLY[this.code]} ${this.short.drive} 드라이브에 약 ${formatBytes(this.short.bytes)} 더 필요해요. 공간을 비운 뒤 다시 해 주세요.`
    return FRIENDLY[this.code]
  }
}

/** 더 필요한 크기를 올려서 알아보기 쉽게 적는다(10MB 단위, 1GB 넘으면 GB). */
function formatBytes(count) {
  const megabytes = Math.max(10, Math.ceil(count / (10 * 1024 * 1024)) * 10)
  return megabytes >= 1024 ? `${(megabytes / 1024).toFixed(1)}GB` : `${megabytes}MB`
}

/** 지금 설치된 폴더의 크기(바이트). 바로가기·연결 폴더는 따라가지 않는다. 모르면 0. */
function installedSize(target) {
  let total = 0
  let count = 0
  const pending = [target]
  while (pending.length > 0) {
    let entries
    try {
      entries = fs.readdirSync(pending.pop(), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (++count > INSTALLED_SCAN_LIMIT) return total
      if (entry.isSymbolicLink()) continue
      const full = path.join(entry.parentPath || entry.path, entry.name)
      try {
        if (entry.isDirectory()) pending.push(full)
        else total += fs.lstatSync(full).size
      } catch {
        // 읽을 수 없는 것은 센 것으로 치지 않는다
      }
    }
  }
  return total
}

// ---------------------------------------------------------------- 목록 형식·서명

function escapeAscii(text) {
  // 파이썬 json.dumps(ensure_ascii=True) 와 같은 결과를 내려고 ASCII 밖 글자를 \uXXXX 로 쓴다
  return text.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function canonicalText(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((k) => `${escapeAscii(JSON.stringify(k))}:${canonicalText(value[k])}`).join(',')}}`
  }
  return escapeAscii(JSON.stringify(value))
}

function canonical(value) {
  return Buffer.from(canonicalText(value), 'ascii')
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function publicKeyObject(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/u.test(hex)) throw new UpdateError('bad_manifest', 'Invalid public key')
  return nodeCrypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' })
}

/** 서명 도구가 쓴다. privateKey 는 crypto 개인키 객체. */
function signManifest(body, privateKey) {
  const signature = nodeCrypto.sign(null, canonical(body), privateKey).toString('base64')
  return canonical({ payload: body, signature })
}

function versionTuple(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){2}$/u.test(value)) {
    throw new UpdateError('bad_manifest', 'Invalid version')
  }
  return value.split('.').map(Number)
}

function compareVersions(a, b) {
  const x = versionTuple(a)
  const y = versionTuple(b)
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  return 0
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value)
}

/** 설치 파일 이름. assetName 에 {version} 이 있으면 그 버전 숫자로 채운다(없으면 고정 이름). */
function assetFor(config, version) {
  return config.assetName.replace('{version}', version)
}

function releaseUrl(config, version) {
  return `https://github.com/${config.repository}/releases/download/v${version}/${assetFor(config, version)}`
}

function channelUrl(config) {
  return `https://raw.githubusercontent.com/${config.repository}/main/updates/stable.json`
}

/**
 * 서명된 목록을 확인한다. 실패하면 UpdateError(code). 성공하면 { version, size, sha256, raw, issued, name, url }.
 * opts: { current, minimum, now(초), publicKey(없으면 config.publicKey) }
 */
function verifyManifest(raw, config, opts = {}) {
  const keyHex = opts.publicKey === undefined ? config.publicKey : opts.publicKey
  if (!keyHex) throw new UpdateError('no_key', 'No publisher key configured')
  if (!Buffer.isBuffer(raw) || raw.length > MANIFEST_LIMIT) throw new UpdateError('bad_manifest', 'Manifest too large')
  let body
  let verified
  try {
    const text = raw.toString('utf8')
    const envelope = JSON.parse(text)
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error('Invalid envelope')
    const names = Object.keys(envelope).sort()
    if (names.length !== 2 || names[0] !== 'payload' || names[1] !== 'signature') throw new Error('Invalid envelope')
    if (text !== canonicalText(envelope)) throw new Error('Manifest is not in canonical form')
    body = envelope.payload
    const encoded = envelope.signature
    if (typeof encoded !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new Error('Invalid signature encoding')
    }
    const signature = Buffer.from(encoded, 'base64')
    verified = nodeCrypto.verify(null, canonical(body), publicKeyObject(keyHex), signature)
  } catch (error) {
    if (error instanceof UpdateError) throw error
    throw new UpdateError('bad_manifest', `Manifest unreadable: ${error && error.name}`)
  }
  if (!verified) throw new UpdateError('bad_signature', 'Publisher signature rejected')
  const fields = ['expires', 'issued', 'product', 'schema', 'sha256', 'size', 'source', 'version']
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join() !== fields.join()) {
    throw new UpdateError('bad_manifest', 'Invalid manifest fields')
  }
  const clock = opts.now === undefined ? Math.floor(Date.now() / 1000) : opts.now
  if (!isInt(body.schema) || body.schema !== 1 || body.product !== config.product) {
    throw new UpdateError('bad_manifest', 'Wrong update product/schema')
  }
  const { issued, expires } = body
  if (!isInt(issued) || !isInt(expires) || !(issued <= clock + 300) || !(clock < expires && expires <= issued + MAX_LIFETIME)) {
    throw new UpdateError('expired', 'Expired or future manifest')
  }
  const version = body.version
  const current = opts.current === undefined ? '0.0.0' : opts.current
  if (compareVersions(version, current) <= 0) throw new UpdateError('not_newer', 'Update is not newer')
  if (opts.minimum && compareVersions(version, opts.minimum) < 0) throw new UpdateError('replay', 'Update replay rejected')
  if (!isInt(body.size) || !(MIN_SIZE <= body.size && body.size <= MAX_SIZE)) throw new UpdateError('bad_size', 'Invalid update size')
  if (typeof body.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(body.sha256)) throw new UpdateError('bad_digest', 'Invalid update digest')
  if (typeof body.source !== 'string' || !/^[a-f0-9]{40}$/u.test(body.source)) throw new UpdateError('bad_manifest', 'Invalid source revision')
  return { version, size: body.size, sha256: body.sha256, raw, issued, name: assetFor(config, version), url: releaseUrl(config, version) }
}

function isReparse(target) {
  try {
    const stat = fs.lstatSync(target)
    return stat.isSymbolicLink() || (typeof stat.isJunction === 'function' && stat.isJunction())
  } catch {
    return true
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = nodeCrypto.createHash('sha256')
    const input = fs.createReadStream(file)
    input.on('error', reject)
    input.on('data', (chunk) => hash.update(chunk))
    input.on('end', () => resolve(hash.digest('hex')))
  })
}

/** 받은 파일이 서명된 목록의 그 파일인지 본다(이름·크기·PE 머리글자·SHA256). */
async function verifyFile(file, release) {
  if (path.basename(file) !== release.name) throw new UpdateError('bad_file', 'Unexpected update file name')
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch {
    throw new UpdateError('bad_file', 'Update file missing')
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== release.size) throw new UpdateError('bad_size', 'Update size/path mismatch')
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(2)
    fs.readSync(fd, head, 0, 2, 0)
    if (head.toString('latin1') !== 'MZ') throw new UpdateError('bad_file', 'Update is not a PE file')
  } finally {
    fs.closeSync(fd)
  }
  if ((await sha256File(file)) !== release.sha256) throw new UpdateError('bad_digest', 'Update digest mismatch')
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), `.state-${nodeCrypto.randomBytes(6).toString('hex')}`)
  try {
    const fd = fs.openSync(temp, 'wx')
    try {
      fs.writeSync(fd, canonical(value))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function readState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** 설치 프로그램이 끝에 남긴 완료 표시의 버전(없거나 읽을 수 없으면 null). 반쯤 설치된 폴더에는 이 표시가 없거나 옛 버전이다. */
function installedVersion(appDir, config) {
  try {
    const text = fs.readFileSync(path.join(appDir, config.installMarker), 'latin1').trim()
    return /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(text) ? text : null
  } catch {
    return null
  }
}

/**
 * 지난 업데이트 시도의 결과: 'none'(시도 없음) · 'done' · 'superseded'(그 뒤 더 새 버전을 직접 설치) · 'unfinished'.
 * 성공은 "지금 버전이 시도한 버전과 같다"가 아니라 "설치 프로그램이 끝에 남긴 완료 표시가 지금 버전과 같다"로만 판정한다.
 */
function updateOutcome(state, current, marker) {
  const target = state && state.installing
  if (!target) return 'none'
  if (marker === null || marker === undefined || marker !== current) return 'unfinished'
  try {
    if (current === target) return 'done'
    return compareVersions(current, target) > 0 ? 'superseded' : 'unfinished'
  } catch {
    return 'unfinished'
  }
}

function dropOldDownloads(root) {
  if (!fs.existsSync(root) || isReparse(root)) return
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name)
    if (!name.startsWith('verified-') || isReparse(dir)) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 설치 프로그램이 아직 쥐고 있는 파일이면 지우지 못한다. 다음에 받을 때 오래된 캐시로 정리된다.
    }
  }
}

// ---------------------------------------------------------------- 공식 주소만 여는 네트워크

function isOfficialUrl(url) {
  // eslint-disable-next-line no-control-regex
  if (typeof url !== 'string' || url.length > 2048 || /[\s\u0000-\u001f]/u.test(url)) return false
  let parts
  try {
    parts = new URL(url)
  } catch {
    return false
  }
  return (
    parts.protocol === 'https:' &&
    OFFICIAL_HOSTS.has(parts.hostname.toLowerCase()) &&
    (parts.port === '' || parts.port === '443') &&
    parts.username === '' &&
    parts.password === ''
  )
}

/** 기본 전송: Node https. 한 번 요청해 응답 스트림(statusCode·headers 가 있는 것)을 돌려준다. 앱이나 시험이 같은 모양의 함수로 바꿀 수 있다. */
function defaultGet(url, { timeoutMs, userAgent }) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': userAgent, Accept: '*/*' }, timeout: timeoutMs }, resolve)
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', reject)
  })
}

/** 공식 GitHub 주소(와 그 주소가 넘겨 주는 공식 파일 서버)만 연다. 응답 스트림을 돌려준다(호출한 쪽이 끝까지 읽거나 destroy). */
async function openOfficial(url, config, deps = {}) {
  const get = deps.get || defaultGet
  const timeoutMs = deps.timeoutMs || 15000
  let target = url
  for (let hop = 0; hop < 6; hop += 1) {
    if (!isOfficialUrl(target)) throw new UpdateError('official_url', 'Not an official address')
    let response
    try {
      response = await get(target, { timeoutMs, userAgent: `${config.product}-updater` })
    } catch (error) {
      if (error instanceof UpdateError) throw error
      throw new UpdateError('offline', error && error.name ? String(error.message).slice(0, 80) : 'request failed')
    }
    const status = response.statusCode
    if ([301, 302, 303, 307, 308].includes(status) && response.headers && response.headers.location) {
      response.resume()
      try {
        target = new URL(response.headers.location, target).toString()
      } catch {
        throw new UpdateError('official_url', 'Bad redirect address')
      }
      continue
    }
    if (status !== 200) {
      response.resume()
      throw new UpdateError([403, 404].includes(status) ? 'no_channel' : 'offline', `HTTP ${status}`)
    }
    return response
  }
  throw new UpdateError('official_url', 'Too many redirects')
}

async function readLimited(response, limit) {
  const chunks = []
  let total = 0
  try {
    for await (const chunk of response) {
      total += chunk.length
      if (total > limit) throw new UpdateError('bad_manifest', 'Manifest too large')
      chunks.push(chunk)
    }
  } catch (error) {
    response.destroy()
    if (error instanceof UpdateError) throw error
    throw new UpdateError('offline', 'Read interrupted')
  }
  return Buffer.concat(chunks)
}

// ---------------------------------------------------------------- 확인·내려받기·설치 파일 실행

class PublisherUpdater {
  /**
   * config: update-product.json 의 값. current: 지금 앱 버전. root: 앱이 쓰는 업데이트 폴더(userData 아래).
   * deps(시험·앱 연결용): get(전송), freeSpace(폴더)→바이트, spawn, now()→초, confirmMs
   */
  constructor(config, current, root, deps = {}) {
    this.config = config
    this.current = current
    this.root = root
    this.deps = deps
  }

  enabled() {
    return Boolean(this.config.publicKey)
  }

  state() {
    return readState(this.root)
  }

  async check(expected) {
    if (!this.config.publicKey) throw new UpdateError('no_key')
    const response = await openOfficial(channelUrl(this.config), this.config, this.deps)
    const raw = await readLimited(response, MANIFEST_LIMIT + 1)
    const release = verifyManifest(raw, this.config, {
      current: this.current,
      minimum: this.state().highest,
      now: this.deps.now ? this.deps.now() : undefined
    })
    const state = this.state()
    state.highest = release.version
    atomicJson(path.join(this.root, 'state.json'), state)
    if (expected && release.version !== expected) throw new UpdateError('changed', `announced ${expected}, signed ${release.version}`)
    return release
  }

  /** 앱 안 업데이트를 쓸 수 있는지 조용히 본다. 예외 없이 'ok' 또는 쓸 수 없는 이유 코드를 돌려준다. */
  async probe(expected) {
    try {
      await this.check(expected)
    } catch (error) {
      if (error instanceof UpdateError) return error.code === 'changed' ? 'not_ready' : error.code
      return 'offline'
    }
    return 'ok'
  }

  guardRoot() {
    fs.mkdirSync(this.root, { recursive: true })
    if (isReparse(this.root)) throw new UpdateError('unsafe_install', 'Reparse update cache')
  }

  freeBytes(target) {
    if (this.deps.freeSpace) return this.deps.freeSpace(target)
    let probe = target
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
    try {
      const stat = fs.statfsSync(probe)
      return stat.bavail * stat.bsize
    } catch {
      return Number.MAX_SAFE_INTEGER
    }
  }

  /**
   * 받기 전(downloaded=false)과 설치 직전(true)에 저장 공간을 본다. 모자라면 얼마가 더 필요한지 알리고 시작하지 않는다.
   * 설치 프로그램은 옛 앱을 먼저 지운 뒤 새 앱을 풀기 때문에 중간에 모자라면 앱이 남지 않는다. 드라이브마다 따로 센다:
   * 받는 폴더(설치 파일 크기, 받은 뒤에는 0), 설치 폴더(새 앱을 푼 크기 ≈ 지금 설치된 크기 + 1/4), 임시 폴더(풀어 놓는 몫 = 설치 파일 크기).
   * 같은 드라이브면 합치고 여유(SPACE_MARGIN)는 한 번만 얹는다.
   */
  ensureSpace(release, downloaded = false) {
    const installDir = this.deps.installDir || path.dirname(process.execPath)
    const tempDir = this.deps.tempDir || os.tmpdir()
    const installed = (this.deps.installedBytes || installedSize)(installDir)
    const volumeOf = this.deps.volumeOf || ((p) => path.parse(path.resolve(p)).root.toLowerCase())
    const unpacked = installed + Math.ceil(installed / INSTALL_GROWTH)
    // 임시 폴더가 설치 폴더와 다른 드라이브면 거기에도 설치 파일 + 새 앱 한 벌(설치된 크기 × 1.25)이 필요하다. 같은 드라이브면 설치 폴더 몫에 이미 들어 있다.
    const tempExtra = volumeOf(tempDir) === volumeOf(installDir) ? 0 : unpacked
    const parts = [
      [this.root, downloaded ? 0 : release.size],
      [installDir, unpacked],
      [tempDir, release.size + tempExtra]
    ]
    const needs = new Map()
    for (const [target, amount] of parts) {
      if (amount <= 0) continue // 이 드라이브에 새로 쓸 것이 없으면 보지 않는다(받은 뒤의 받는 폴더)
      const key = volumeOf(target)
      if (!needs.has(key)) needs.set(key, { target, need: SPACE_MARGIN })
      needs.get(key).need += amount
    }
    for (const { target, need } of needs.values()) {
      const free = this.freeBytes(target)
      if (free < need) {
        const error = new UpdateError('disk_full', `need ${need}, free ${free}`)
        error.short = { drive: path.parse(path.resolve(target)).root.replace(/[\\/]+$/, '').toUpperCase() || String(target), bytes: need - free }
        throw error
      }
    }
  }

  async download(release, { isCancelled = () => false, onProgress } = {}) {
    this.guardRoot()
    this.pruneCache()
    this.ensureSpace(release)
    if (!isOfficialUrl(release.url)) throw new UpdateError('official_url', release.url)
    const directory = fs.mkdtempSync(path.join(this.root, 'verified-'))
    const target = path.join(directory, release.name)
    const started = Date.now()
    try {
      const response = await openOfficial(release.url, this.config, this.deps)
      let total = 0
      const fd = fs.openSync(target, 'wx')
      try {
        try {
          for await (const chunk of response) {
            if (isCancelled()) throw new UpdateError('cancelled')
            if (Date.now() - started > DOWNLOAD_SECONDS * 1000) throw new UpdateError('timeout')
            total += chunk.length
            if (total > release.size) throw new UpdateError('bad_size', 'Oversized update')
            try {
              fs.writeSync(fd, chunk)
            } catch (error) {
              throw new UpdateError('disk_full', String(error && error.message).slice(0, 100))
            }
            if (onProgress) onProgress(total, release.size)
          }
        } catch (error) {
          response.destroy()
          if (error instanceof UpdateError) throw error
          throw new UpdateError('offline', 'Download interrupted')
        }
        if (isCancelled()) throw new UpdateError('cancelled')
        if (total < release.size) throw new UpdateError('offline', `Download ended early: ${total} of ${release.size}`)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      await verifyFile(target, release)
      atomicJson(path.join(directory, 'manifest.json'), JSON.parse(release.raw.toString('utf8')))
      return target
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true })
      throw error
    }
  }

  /** 서명이 확인된 캐시 두 개만 남기고, 내 것이 아닌 폴더는 건드리지 않는다. */
  pruneCache() {
    if (!fs.existsSync(this.root)) return
    if (isReparse(this.root)) throw new UpdateError('unsafe_install', 'Reparse update cache')
    const owned = []
    for (const name of fs.readdirSync(this.root)) {
      if (!name.startsWith('verified-')) continue
      const directory = path.join(this.root, name)
      try {
        if (!fs.statSync(directory).isDirectory() || isReparse(directory)) continue
        const raw = fs.readFileSync(path.join(directory, 'manifest.json'))
        const body = JSON.parse(raw.toString('utf8')).payload
        verifyManifest(raw, this.config, { now: body.issued })
        owned.push({ directory, mtime: fs.statSync(directory).mtimeMs })
      } catch {
        // 내 것이 아니거나 깨진 폴더는 그대로 둔다
      }
    }
    owned.sort((a, b) => b.mtime - a.mtime)
    for (const item of owned.slice(2)) fs.rmSync(item.directory, { recursive: true, force: true })
  }

  /** 끝나지 않은 업데이트를 이어갈 받아 둔 설치 파일과 그 서명 목록 { setup, release } (없으면 null). */
  pendingSetup(version) {
    if (!fs.existsSync(this.root) || isReparse(this.root)) return null
    const folders = fs
      .readdirSync(this.root)
      .filter((name) => name.startsWith('verified-'))
      .map((name) => path.join(this.root, name))
      .filter((directory) => {
        try {
          return fs.statSync(directory).isDirectory() && !isReparse(directory)
        } catch {
          return false
        }
      })
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const directory of folders) {
      try {
        const raw = fs.readFileSync(path.join(directory, 'manifest.json'))
        const body = JSON.parse(raw.toString('utf8')).payload
        const release = verifyManifest(raw, this.config, { now: body.issued })
        const setup = path.join(directory, release.name)
        if (release.version === version && fs.existsSync(setup) && !isReparse(setup)) return { setup, release }
      } catch {
        // 다음 폴더를 본다
      }
    }
    return null
  }

  /**
   * 받아 둔 설치 파일의 서명·크기·SHA256 을 다시 확인하고 실행한다. 실행이 확인되면 프로세스를 돌려준다.
   * 실패하면 UpdateError 이고 앱은 그대로 남는다(설치 파일도 지우지 않는다). resume: 끝나지 않은 같은 버전을 다시 설치하는 경우라
   * "지금 버전보다 높다" 조건만 뺀다(서명·만료·되돌리기 거부는 그대로).
   */
  async launchInstaller(setup, release, { resume = false, extraArgs = [] } = {}) {
    const verified = verifyManifest(release.raw, this.config, {
      current: resume ? '0.0.0' : this.current,
      minimum: this.state().highest,
      now: this.deps.now ? this.deps.now() : undefined
    })
    this.ensureSpace(verified, true) // 설치 파일은 이미 받아 둔 것이라 설치 폴더·임시 폴더만 본다
    if (isReparse(path.dirname(setup)) || isReparse(this.root)) throw new UpdateError('unsafe_install', 'Reparse update folder')
    await verifyFile(setup, verified)
    const statePath = path.join(this.root, 'state.json')
    const previous = this.state().installing
    try {
      const state = this.state()
      state.installing = verified.version
      atomicJson(statePath, state)
    } catch {
      // 새 버전으로 켜졌는지 다음 시작에 알리기 위한 표시일 뿐이다
    }
    const rollback = () => {
      try {
        const state = this.state()
        if (previous === undefined) delete state.installing
        else state.installing = previous
        atomicJson(statePath, state)
      } catch {
        // 되돌리지 못해도 앱은 그대로다
      }
    }
    const args = [...this.config.setupArgs, ...extraArgs]
    let child
    try {
      child = await new Promise((resolve, reject) => {
        const process_ = (this.deps.spawn || spawn)(setup, args, { detached: true, shell: false, stdio: 'ignore', windowsHide: true })
        process_.once('error', reject)
        process_.once('spawn', () => resolve(process_))
      })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.removeListener('exit', onExit)
          resolve()
        }, this.deps.confirmMs === undefined ? LAUNCH_CONFIRM_MS : this.deps.confirmMs)
        const onExit = (code) => {
          clearTimeout(timer)
          const blocked = code === 87 || code === 5
          reject(new UpdateError(blocked ? 'install_blocked' : 'launch', `Installer exited at once with ${code}`))
        }
        child.once('exit', onExit)
      })
    } catch (error) {
      rollback()
      if (error instanceof UpdateError) throw error
      throw new UpdateError('launch', `Installer could not be started: ${error && error.code ? error.code : 'error'}`)
    }
    child.unref()
    return child
  }
}

module.exports = {
  FRIENDLY,
  UpdateError,
  PublisherUpdater,
  MANIFEST_LIMIT,
  MIN_SIZE,
  MAX_SIZE,
  SPACE_MARGIN,
  INSTALL_GROWTH,
  OFFICIAL_HOSTS,
  formatBytes,
  installedSize,
  canonical,
  signManifest,
  verifyManifest,
  versionTuple,
  compareVersions,
  assetFor,
  releaseUrl,
  channelUrl,
  isOfficialUrl,
  openOfficial,
  verifyFile,
  sha256File,
  atomicJson,
  readState,
  installedVersion,
  updateOutcome,
  dropOldDownloads
}
