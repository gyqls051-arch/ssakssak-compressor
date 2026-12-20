'use strict'
/**
 * 앱 안 업데이트 서명 도구 (Electron 앱용) — 오너 PC 에서만, 릴리스할 때 한 번 쓴다. 세 앱이 같은 바이트로 쓴다.
 * 파이썬 앱의 publisher_sign.py 와 같은 목록 형식(updates/stable.json)을 만든다.
 *
 * 원칙
 *   - 개인키는 이 Windows 계정에서만 풀 수 있게(DPAPI) 오너 PC 의 파일에만 둔다. 저장소·GitHub 비밀값·환경변수에 두지 않고
 *     화면·로그·명령줄에도 내보내지 않는다.
 *   - 서명은 릴리스마다 오너가 직접 한 번 한다. 유효기간은 1년(365일).
 *   - 이 도구는 설치 파일을 받아 오지 않는다. 오너가 릴리스 페이지에서 받아 확인한 설치 파일을 --setup 으로 주고, 크기와 SHA256 을
 *     --size · --sha256 으로 직접 넣어야만 서명한다. 서명 전에 GitHub 빌드 증명(gh attestation verify)으로 그 설치 파일이
 *     우리 저장소에서 만든 것인지 확인한다.
 *
 *   node scripts/publisher-sign.js inspect --setup <exe>
 *   node scripts/publisher-sign.js keygen [--patch]       새 열쇠를 만들어 DPAPI 로 감싸 두고 공개키를 보여 준다(--patch: update-product.json 에 채운다)
 *   node scripts/publisher-sign.js pubkey [--patch]       이미 만든 열쇠에서 공개키를 다시 보여 준다
 *   node scripts/publisher-sign.js sign --version 1.2.3 --setup <exe> --size N --sha256 H --source <40자리 커밋> [--out updates/stable.json]
 *   node scripts/publisher-sign.js verify [--file updates/stable.json] [--current 0.0.0]
 */
const fs = require('node:fs')
const path = require('node:path')
const nodeCrypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const MODULE_CANDIDATES = ['src/main/publisher-update.js', 'electron/publisher-update.js', 'publisher-update.js']
const PRODUCT_CANDIDATES = ['src/main/update-product.json', 'electron/update-product.json', 'update-product.json']
const find = (list) => {
  const hit = list.map((p) => path.join(ROOT, p)).find((p) => fs.existsSync(p))
  if (!hit) throw new Error(`찾을 수 없음: ${list.join(' | ')}`)
  return hit
}
const productFile = find(PRODUCT_CANDIDATES)
const config = JSON.parse(fs.readFileSync(productFile, 'utf8'))
const pu = require(find(MODULE_CANDIDATES))
const LIFETIME_DAYS = 365

function args(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[argv[i].slice(2)] = true
      else out[argv[i].slice(2)] = argv[(i += 1)]
    } else out._.push(argv[i])
  }
  return out
}

function keyFile() {
  const base = process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local')
  return path.join(base, 'SsakKimchi', 'publisher-keys', `${config.product}.key.dpapi`)
}

function dpapi(mode, base64) {
  const script =
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
    `$r=[Security.Cryptography.ProtectedData]::${mode === 'protect' ? 'Protect' : 'Unprotect'}($b,$null,'CurrentUser'); [Convert]::ToBase64String($r)`
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: base64, encoding: 'utf8', windowsHide: true })
  if (run.status !== 0) throw new Error('DPAPI 처리에 실패했습니다')
  return run.stdout.trim()
}

function loadKey() {
  const wrapped = fs.readFileSync(keyFile(), 'utf8').trim()
  const seed = Buffer.from(dpapi('unprotect', wrapped), 'base64')
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
  return nodeCrypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
}

function publicHex(privateKey) {
  return nodeCrypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
}

function patchPublicKey(hex) {
  const next = { ...config, publicKey: hex }
  fs.writeFileSync(productFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  console.log(`${path.relative(ROOT, productFile)} 의 publicKey 를 채웠습니다.`)
}

function parseGhVersion(text) {
  const m = /\bgh\s+version\s+(\d+)\.(\d+)\.(\d+)\b/iu.exec(String(text || ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function ghCommand() {
  return process.env.GH_PATH || 'gh'
}

function requireGhVersion() {
  const run = spawnSync(ghCommand(), ['--version'], { encoding: 'utf8', windowsHide: true })
  if (run.error || run.status !== 0) throw new Error('gh 명령을 실행하지 못했습니다. GitHub CLI(gh) 2.102.0 이상을 설치하고 로그인한 뒤 다시 하세요.')
  const v = parseGhVersion(`${run.stdout || ''}\n${run.stderr || ''}`)
  if (!v) throw new Error('gh 버전을 확인하지 못했습니다. GitHub CLI(gh) 2.102.0 이상이 필요합니다.')
  if (v[0] < 2 || (v[0] === 2 && v[1] < 102)) throw new Error(`gh ${v.join('.')} 는 너무 오래됐습니다. GitHub CLI(gh) 2.102.0 이상이 필요합니다.`)
}

function fingerprint(setup) {
  const data = fs.readFileSync(setup)
  if (data.subarray(0, 2).toString('latin1') !== 'MZ') throw new Error('설치 파일(.exe)이 아닙니다')
  return { size: data.length, sha256: nodeCrypto.createHash('sha256').update(data).digest('hex') }
}

function main() {
  const a = args(process.argv.slice(2))
  const command = a._[0]
  if (command === 'inspect') {
    const f = fingerprint(String(a.setup))
    console.log(`size   ${f.size}\nsha256 ${f.sha256}\n(릴리스 페이지의 SHA256SUMS.txt 해당 줄과 눈으로 맞춰 보세요)`)
  } else if (command === 'keygen') {
    if (fs.existsSync(keyFile())) throw new Error(`이미 열쇠가 있습니다: ${keyFile()} (pubkey 로 공개키를 다시 보세요)`)
    const { privateKey } = nodeCrypto.generateKeyPairSync('ed25519')
    const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
    fs.mkdirSync(path.dirname(keyFile()), { recursive: true })
    fs.writeFileSync(keyFile(), dpapi('protect', seed.toString('base64')), { flag: 'wx' })
    const hex = publicHex(privateKey)
    console.log(`공개키: ${hex}`)
    if (a.patch) patchPublicKey(hex)
  } else if (command === 'pubkey') {
    const hex = publicHex(loadKey())
    console.log(`공개키: ${hex}`)
    if (a.patch) patchPublicKey(hex)
  } else if (command === 'sign') {
    const key = loadKey()
    const f = fingerprint(String(a.setup))
    if (String(f.size) !== String(a.size) || f.sha256 !== String(a.sha256).toLowerCase()) throw new Error('--size · --sha256 이 설치 파일과 다릅니다')
    if (!/^[a-f0-9]{40}$/u.test(String(a.source))) throw new Error('--source 는 40자리 소문자 git 커밋이어야 합니다')
    pu.versionTuple(String(a.version))
    const tagCommit = spawnSync('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', `refs/tags/v${String(a.version)}^{commit}`], { encoding: 'utf8', windowsHide: true })
    const sourceCommit = String(tagCommit.stdout || '').trim()
    if (tagCommit.status !== 0 || !sourceCommit) throw new Error(`이 저장소에 v${String(a.version)} 태그가 없습니다. 태그를 가져온 뒤 다시 하세요`)
    if (sourceCommit !== String(a.source)) throw new Error(`--source 가 v${String(a.version)} 태그의 커밋(${sourceCommit.slice(0, 12)})과 다릅니다`)
    requireGhVersion()
    const attest = spawnSync(ghCommand(), ['attestation', 'verify', String(a.setup), '--repo', config.repository,
      '--signer-workflow', `${config.repository}/.github/workflows/release.yml`,
      '--source-ref', `refs/tags/v${String(a.version)}`, '--source-digest', sourceCommit,
      '--deny-self-hosted-runners'], { encoding: 'utf8', windowsHide: true })
    if (attest.status !== 0) throw new Error('GitHub 빌드 증명(gh attestation verify)을 확인하지 못해 서명하지 않았습니다')
    const now = Math.floor(Date.now() / 1000)
    const body = { schema: 1, product: config.product, version: String(a.version), issued: now, expires: now + LIFETIME_DAYS * 86400, size: f.size, sha256: f.sha256, source: String(a.source) }
    const raw = pu.signManifest(body, key)
    pu.verifyManifest(raw, config, { current: '0.0.0', publicKey: publicHex(key), now })
    const out = path.resolve(ROOT, String(a.out || 'updates/stable.json'))
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, raw)
    console.log(`서명한 목록: ${out}`)
  } else if (command === 'verify') {
    const raw = fs.readFileSync(path.resolve(ROOT, String(a.file || 'updates/stable.json')))
    const r = pu.verifyManifest(raw, config, { current: String(a.current || '0.0.0') })
    console.log(`확인됨: ${config.product} ${r.version} (${r.size} bytes, sha256 ${r.sha256.slice(0, 12)}…)`)
  } else {
    console.log('사용: inspect | keygen | pubkey | sign | verify  (파일 머리의 설명 참고)')
    process.exitCode = 2
  }
}

try {
  main()
} catch (error) {
  console.error(`오류: ${error.message}`)
  process.exitCode = 1
}
