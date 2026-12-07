const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const zlib = require('node:zlib')
const { test, afterEach } = require('node:test')

const execFileAsync = promisify(execFile)
const packageVersion = require('./package.json').version
const indexPath = path.join(__dirname, 'index.js')
const servers = []
const launcherTestEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('OPUTE_') && key !== 'MCP_AUTH_TOKEN')
)
launcherTestEnv.OPUTE_REMOTE_AGENT_ID = 'npm-launcher-test-' + crypto.randomUUID()

// The workload slice the agent renders (opute-host-resource-policy.v2); the
// launcher writes this exact text (D56).
const WORKLOAD_SLICE_UNIT = '[Unit]\nDescription=Opute killable workload slice (opute-host-resource-policy.v2)\n\n[Slice]\nMemoryHigh=10G\nMemoryMax=11G\nMemorySwapMax=1G\nCPUQuota=600%\nCPUWeight=100\nTasksMax=4096\n'

// A fake user manager: `systemctl` and `loginctl` first on PATH and a private
// XDG_CONFIG_HOME. `systemctl` logs each call and fails every call when there
// is no user manager. It answers `--user cat opute-workload.slice` from the
// config dir (or `elsewhere`), and runs an opute-host-agent unit as systemd
// would: ExecStart with the unit's EnvironmentFile, and only FAKE_* and HOME
// from the manager's own environment, its output appended to StandardOutput.
// `loginctl` answers Linger.
const FAKE_SYSTEMCTL = `
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const [log, state, userManager, elsewhere] = process.argv.slice(2, 6)
const args = process.argv.slice(6)
fs.appendFileSync(log, args.join(' ') + '\\n')
if (userManager !== '1') process.exit(1)
const unitDir = path.join(process.env.XDG_CONFIG_HOME, 'systemd', 'user')
const unit = args[args.length - 1]
const service = /^opute-host-agent(-[0-9a-f]{8})?\\.service$/.test(unit)
const pidFile = path.join(state, unit + '.pid')
const enabled = path.join(state, unit + '.enabled')
const alive = () => {
  try { const pid = Number(fs.readFileSync(pidFile, 'utf8')); process.kill(pid, 0); return pid } catch { return 0 }
}
const unquote = value => value.replace(/\\\\(.)/g, '$1')
const stop = () => {
  const pid = alive()
  if (pid) {
    process.kill(pid, 'SIGTERM')
    const deadline = Date.now() + 5000
    while (alive() && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  fs.rmSync(pidFile, { force: true })
}
const start = () => {
  const text = fs.readFileSync(path.join(unitDir, unit), 'utf8')
  const value = key => (text.match(new RegExp('^' + key + '=(.*)$', 'm')) || [])[1]
  const argv = [...value('ExecStart').matchAll(/"((?:[^"\\\\]|\\\\.)*)"/g)]
    .map(match => unquote(match[1]).replace(/%%/g, '%').replace(/\\$\\$/g, '$'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('FAKE_') || key === 'HOME'))
  for (const line of fs.readFileSync(value('EnvironmentFile'), 'utf8').split('\\n')) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\\\]|\\\\.)*)"$/)
    if (match) env[match[1]] = unquote(match[2])
  }
  const out = fs.openSync(value('StandardOutput').replace(/^append:/, ''), 'a')
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ['ignore', out, out], env })
  child.unref()
  fs.writeFileSync(pidFile, String(child.pid))
}
const line = args.join(' ')
if (line === '--user cat opute-workload.slice') {
  process.exit(elsewhere === '1' || fs.existsSync(path.join(unitDir, 'opute-workload.slice')) ? 0 : 1)
}
if (line === '--user show-environment' || line === '--user daemon-reload') process.exit(0)
if (!service) process.exit(1)
if (line === '--user enable ' + unit) {
  if (!fs.existsSync(path.join(unitDir, unit))) process.exit(1)
  fs.writeFileSync(enabled, '')
  process.exit(0)
}
if (line === '--user restart ' + unit) { stop(); start(); process.exit(0) }
if (line === '--user disable --now ' + unit) { stop(); fs.rmSync(enabled, { force: true }); process.exit(0) }
if (line === '--user is-active ' + unit) process.exit(alive() ? 0 : 3)
if (line === '--user is-enabled ' + unit) process.exit(fs.existsSync(enabled) ? 0 : 1)
if (line === '--user show -p MainPID --value ' + unit) { console.log(alive()); process.exit(0) }
process.exit(1)
`

function fakeSystemd({ userManager = true, elsewhere = false, linger = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-fake-systemd-'))
  const bin = path.join(dir, 'bin')
  const config = path.join(dir, 'config')
  const state = path.join(dir, 'state')
  const log = path.join(dir, 'systemctl.log')
  fs.mkdirSync(bin)
  fs.mkdirSync(state)
  fs.writeFileSync(path.join(dir, 'systemctl.js'), FAKE_SYSTEMCTL)
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh
exec "${process.execPath}" "${path.join(dir, 'systemctl.js')}" "${log}" "${state}" ${userManager ? 1 : 0} ${elsewhere ? 1 : 0} "$@"
`, { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'loginctl'), `#!/bin/sh
[ "$1" = show-user ] && [ "$3 $4 $5" = "-p Linger --value" ] && { echo ${linger ? 'yes' : 'no'}; exit 0; }
exit 1
`, { mode: 0o755 })
  const units = path.join(config, 'systemd', 'user')
  return {
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: config },
    slice: path.join(units, 'opute-workload.slice'),
    unit: name => path.join(units, name),
    settings: name => path.join(config, 'opute', 'launcher', name),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
  }
}

// D68: the unit and settings file of a runtime directory set by
// OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR.
function serviceId(runtimeDir) {
  return crypto.createHash('sha256').update(path.resolve(runtimeDir)).digest('hex').slice(0, 8)
}

// A stand-in agent that serves /health with its instance id and reports its
// arguments and environment to FAKE_ENV_REPORT.
function serviceAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-service-agent-'))
  const binary = path.join(dir, 'fake-host-agent.js')
  fs.writeFileSync(binary, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('9.9.9-fake'); process.exit(0) }
const fs = require('node:fs')
const http = require('node:http')
if (process.env.FAKE_ENV_REPORT) fs.writeFileSync(process.env.FAKE_ENV_REPORT, JSON.stringify({
  args: process.argv.slice(2),
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FAKE_'))),
}))
if (process.env.FAKE_EXIT) process.exit(Number(process.env.FAKE_EXIT))
const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.end(JSON.stringify({ ok: true, localInstanceId: process.env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID || null }))
    return
  }
  response.end('{}')
})
server.listen(Number(process.env.HOST_MCP_PORT), process.env.HOST_MCP_BIND_HOST)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`, { mode: 0o700 })
  return { binary, report: path.join(dir, 'report.json') }
}

// D69: a fake `sudo` first on PATH. It reports its arguments, whether its
// stdin is the launcher's own, and the agent identity it was given, prints a
// line as the agent's setup would, and exits with FAKE_SUDO_EXIT.
function fakeSudo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-fake-sudo-'))
  const bin = path.join(dir, 'bin')
  const report = path.join(dir, 'report.json')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'sudo'), `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  args: process.argv.slice(2),
  stdin: fs.readFileSync(0, 'utf8'),
  identity: process.env.OPUTE_REMOTE_AGENT_ID || null,
  token: process.env.MCP_AUTH_TOKEN || null,
}))
console.log('{"incusAdmin": "fake"}')
process.exit(Number(process.env.FAKE_SUDO_EXIT || 0))
`, { mode: 0o755 })
  return {
    path: bin,
    called: () => fs.existsSync(report),
    report: () => JSON.parse(fs.readFileSync(report, 'utf8')),
  }
}

// Runs `setup` as a terminal would: `input` is what the user types.
async function runSetup(env, input = '') {
  const child = require('node:child_process').spawn(process.execPath, [indexPath, 'setup'], { env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.end(input)
  const code = await new Promise(resolve => child.on('exit', resolve))
  return { code, stdout, stderr }
}

function canUnshareRoot() {
  return require('node:child_process').spawnSync('unshare', ['-r', 'true']).status === 0
}

// A stand-in agent for foreground starts: records that it ran, then exits.
function markerBinary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-marker-agent-'))
  const marker = path.join(dir, 'ran')
  const binary = path.join(dir, 'agent')
  fs.writeFileSync(binary, `#!/bin/sh\necho "$*" > "${marker}"\nexit 0\n`, { mode: 0o755 })
  return { binary, ran: () => fs.existsSync(marker) }
}

async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForClosed(url, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const open = await new Promise(resolve => {
      const request = http.get(url, response => {
        response.resume()
        response.on('end', () => resolve(true))
      })
      request.on('error', () => resolve(false))
      request.setTimeout(250, () => { request.destroy(); resolve(false) })
    })
    if (!open) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`listener did not close: ${url}`)
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

test('downloads, verifies, caches, and re-verifies the release binary', { skip: process.platform !== 'linux' }, async () => {
  const binary = Buffer.from('#!/bin/sh\nexit 0\n')
  const archive = zlib.gzipSync(binary)
  const checksum = crypto.createHash('sha256').update(archive).digest('hex')
  let archiveRequests = 0
  const server = http.createServer((request, response) => {
    if (request.url.endsWith('/SHA256SUMS')) {
      response.end(`${checksum}  host-agent-linux-x64.gz\n`)
      return
    }
    if (request.url.endsWith('/host-agent-linux-x64.gz')) {
      archiveRequests++
      response.end(archive)
      return
    }
    response.writeHead(404)
    response.end()
  })
  servers.push(server)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-launcher-'))
  const env = {
    ...launcherTestEnv,
    OPUTE_HOST_AGENT_CACHE_DIR: cacheDir,
    OPUTE_HOST_AGENT_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
  }

  await execFileAsync(process.execPath, [indexPath, 'start'], { env, timeout: 10_000 })
  assert.equal(archiveRequests, 1)
  const cached = path.join(cacheDir, packageVersion, 'host-agent-linux-x64')
  fs.appendFileSync(cached, 'corruption')
  await execFileAsync(process.execPath, [indexPath, 'start'], { env, timeout: 10_000 })
  assert.equal(archiveRequests, 2)

  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start'], {
      env: {
        ...env,
        OPUTE_HOST_AGENT_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'opute-bad-checksum-')),
        OPUTE_HOST_AGENT_SHA256: '0'.repeat(64),
      },
      timeout: 10_000,
    }),
    error => error.stderr.includes('checksum mismatch')
  )
})

test('start requires an explicit canonical Host Agent identity before resolving a binary', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-missing-agent-id-'))
  try {
    await assert.rejects(
      execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
        env: {
          ...launcherTestEnv,
          ...fakeSystemd({ userManager: false }).env,
          OPUTE_REMOTE_AGENT_ID: '',
          OPUTE_HOST_AGENT_BINARY: path.join(runtimeDir, 'missing-binary'),
          OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: path.join(runtimeDir, 'runtime'),
        },
        timeout: 10_000,
      }),
      error => error.stderr.includes('OPUTE_REMOTE_AGENT_ID is required')
    )
    assert.equal(fs.existsSync(path.join(runtimeDir, 'runtime', 'daemon.json')), false)
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('missing local binary fails closed before a listener is claimed', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start'], {
      env: {
        ...launcherTestEnv,
        OPUTE_HOST_AGENT_BINARY: path.join(os.tmpdir(), 'opute-missing-host-agent-binary'),
      },
      timeout: 10_000,
    }),
    error => /ENOENT|not found/i.test(error.stderr)
  )
})

test('url prints the default Streamable HTTP endpoint', async () => {
  const { stdout } = await execFileAsync(process.execPath, [indexPath, 'url'], {
    env: {
      ...launcherTestEnv,
      HOST_MCP_PORT: '3014',
      HOST_MCP_BIND_HOST: '127.0.0.1',
      OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'opute-url-')),
    },
    timeout: 10_000,
  })
  assert.equal(stdout.trim(), 'http://127.0.0.1:3014/mcp')
})

test('background daemon start/status/stop owns its listener and strips platform credentials', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-daemon-runtime-'))
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-daemon-binary-'))
  const fakeBinary = path.join(fakeDir, 'fake-host-agent.js')
  const envReport = path.join(runtimeDir, 'env.json')
  fs.writeFileSync(fakeBinary, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('9.9.9-fake'); process.exit(0) }
const fs = require('node:fs')
const http = require('node:http')
fs.writeFileSync(process.env.FAKE_ENV_REPORT, JSON.stringify({
  mcpUrl: process.env.OPUTE_MCP_URL || null,
  mcpAuth: process.env.MCP_AUTH_TOKEN || null,
  agentId: process.env.OPUTE_REMOTE_AGENT_ID || null,
  reverseTunnel: process.env.OPUTE_REVERSE_TUNNEL || null,
  leftover: ['OPUTE_AGENT_MODE', 'OPUTE_HOST_ALLOW_MUTATIONS', 'OPUTE_STANDALONE_ALLOW_MUTATIONS']
    .filter(key => key in process.env),
  args: process.argv.slice(2),
  transport: process.env.OPUTE_TRANSPORT || null,
  localInstanceId: process.env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID || null,
}, null, 2))
const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.end(JSON.stringify({ ok: true, localInstanceId: process.env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID || null }))
    return
  }
  response.end('{}')
})
server.listen(Number(process.env.HOST_MCP_PORT), process.env.HOST_MCP_BIND_HOST)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`, { mode: 0o700 })

  // D68: without a user manager the daemon is a process, as before.
  const env = {
    ...launcherTestEnv,
    OPUTE_HOST_AGENT_BINARY: fakeBinary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    OPUTE_STANDALONE_STATE_DIR: path.join(runtimeDir, 'state'),
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
    FAKE_ENV_REPORT: envReport,
    OPUTE_MCP_URL: 'https://platform.example/mcp',
    OPUTE_REVERSE_TUNNEL: 'true',
    OPUTE_REMOTE_AGENT_ID: 'test-local-agent-identity',
    MCP_AUTH_TOKEN: 'platform-secret',
    // Settings of earlier releases: stripped, so they grant nothing.
    OPUTE_AGENT_MODE: 'standalone',
    OPUTE_HOST_ALLOW_MUTATIONS: 'true',
    OPUTE_STANDALONE_ALLOW_MUTATIONS: 'true',
    ...fakeSystemd({ userManager: false }).env,
  }
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  assert.equal(started.stdout.trim(), `http://127.0.0.1:${port}/mcp`)
  assert.match(started.stderr, /no systemd user session/)
  assert.match(started.stderr, /stops when this session ends/)
  const daemonStatePath = path.join(runtimeDir, 'daemon.json')
  const firstState = JSON.parse(fs.readFileSync(daemonStatePath, 'utf8'))
  const startedAgain = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  assert.equal(startedAgain.stdout.trim(), started.stdout.trim())
  const secondState = JSON.parse(fs.readFileSync(daemonStatePath, 'utf8'))
  assert.equal(secondState.pid, firstState.pid)
  assert.equal(typeof secondState.instanceId, 'string')
  const status = await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })
  const statusJson = JSON.parse(status.stdout)
  assert.equal(statusJson.running, true)
  assert.equal(statusJson.healthy, true)
  assert.equal(statusJson.launcherVersion, packageVersion)
  assert.equal(statusJson.agentVersion, '9.9.9-fake')
  assert.equal(statusJson.mode, 'process')
  assert.equal(statusJson.startsAtBoot, false)
  const childEnv = JSON.parse(fs.readFileSync(envReport, 'utf8'))
  assert.deepEqual(childEnv, {
    mcpUrl: null,
    mcpAuth: 'platform-secret',
    agentId: 'test-local-agent-identity',
    reverseTunnel: null,
    leftover: [],
    args: ['--transport=http'],
    transport: null,
    localInstanceId: secondState.instanceId,
  })

  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${port}/health`)
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), false)
})

// D68: with a user manager, a background start runs the agent as a user
// service with a private settings file, so it outlives the session that ran
// the launcher and comes back at boot.
test('background start runs the agent as a user service with a private settings file', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-service-home-'))
  const systemd = fakeSystemd({ linger: true })
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    ...systemd.env,
    HOME: home,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
    FAKE_ENV_REPORT: agent.report,
    OPUTE_REMOTE_AGENT_ID: 'test-service-identity',
    MCP_AUTH_TOKEN: 'service-secret',
    OPUTE_MCP_URL: 'https://platform.example/mcp',
    CLOUDFLARE_API_BASE: 'https://cloudflare.example/client/v4',
    NO_PROXY: '127.0.0.1,localhost',
    OPUTE_HOST_AGENT_INSTANCE_ROOT: path.join(home, 'instance'),
    UNRELATED_SHELL_SECRET: 'must-not-persist',
  }
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--background', '--allow-mutations'], { env, timeout: 20_000 })
  assert.equal(started.stdout.trim(), `http://127.0.0.1:${port}/mcp`)
  assert.doesNotMatch(started.stderr, /enable-linger/)

  // The default runtime directory owns the plain names.
  const unitPath = systemd.unit('opute-host-agent.service')
  const settingsPath = systemd.settings('agent.env')
  const unit = fs.readFileSync(unitPath, 'utf8')
  assert.match(unit.split('\n')[0], /^# Written by @opute\/host-agent/)
  assert.match(unit, new RegExp(`^ExecStart="${agent.binary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" "--transport=http" "--allow-mutations"$`, 'm'))
  assert.match(unit, new RegExp(`^EnvironmentFile=${settingsPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'))
  assert.match(unit, /^Restart=on-failure$/m)
  assert.match(unit, /^WantedBy=default\.target$/m)
  assert.match(unit, new RegExp(`^StandardOutput=append:${path.join(home, '.cache', 'opute', 'host-agent', 'standalone', 'daemon.log').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'))
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(settingsPath)).mode & 0o777, 0o700)
  const settings = fs.readFileSync(settingsPath, 'utf8')
  assert.match(settings, /^MCP_AUTH_TOKEN="service-secret"$/m)
  assert.match(settings, /^OPUTE_REMOTE_AGENT_ID="test-service-identity"$/m)
  assert.match(settings, /^CLOUDFLARE_API_BASE=/m)
  assert.match(settings, /^NO_PROXY=/m)
  assert.match(settings, /^PATH=/m)
  assert.doesNotMatch(settings, /UNRELATED_SHELL_SECRET|OPUTE_MCP_URL|^HOME=/m)
  assert.ok(systemd.calls().includes('--user enable opute-host-agent.service'))
  assert.ok(systemd.calls().includes('--user restart opute-host-agent.service'))

  // The agent runs from the unit, with the settings file's environment only.
  const report = JSON.parse(fs.readFileSync(agent.report, 'utf8'))
  assert.deepEqual(report.args, ['--transport=http', '--allow-mutations'])
  assert.equal(report.env.MCP_AUTH_TOKEN, 'service-secret')
  assert.equal(report.env.UNRELATED_SHELL_SECRET, undefined)
  assert.equal(report.env.OPUTE_MCP_URL, undefined)
  // Q7: a second agent, such as the published-package canary, keeps its
  // instance lock and state apart from the user's own agent.
  assert.equal(report.env.OPUTE_HOST_AGENT_INSTANCE_ROOT, path.join(home, 'instance'))

  const state = JSON.parse(fs.readFileSync(path.join(home, '.cache', 'opute', 'host-agent', 'standalone', 'daemon.json'), 'utf8'))
  assert.equal(state.mode, 'service')
  assert.equal(state.unit, 'opute-host-agent.service')
  const status = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  assert.equal(status.running, true)
  assert.equal(status.healthy, true)
  assert.equal(status.mode, 'service')
  assert.equal(status.startsAtBoot, true)
  assert.equal(status.agentVersion, '9.9.9-fake')
  assert.equal(Number.isInteger(status.pid) && status.pid > 0, true)

  // An unchanged second start changes nothing.
  const restarts = systemd.calls().filter(call => call.startsWith('--user restart')).length
  const again = await execFileAsync(process.execPath, [indexPath, 'start', '--background', '--allow-mutations'], { env, timeout: 20_000 })
  assert.equal(again.stdout.trim(), started.stdout.trim())
  assert.equal(systemd.calls().filter(call => call.startsWith('--user restart')).length, restarts)
  const statusAgain = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  assert.equal(statusAgain.pid, status.pid)

  // Changed settings rewrite the file and restart the service.
  const rotated = await execFileAsync(process.execPath, [indexPath, 'start', '--background', '--allow-mutations'], {
    env: { ...env, MCP_AUTH_TOKEN: 'rotated-secret' }, timeout: 20_000,
  })
  assert.equal(rotated.stdout.trim(), started.stdout.trim())
  assert.equal(systemd.calls().filter(call => call.startsWith('--user restart')).length, restarts + 1)
  assert.equal(JSON.parse(fs.readFileSync(agent.report, 'utf8')).env.MCP_AUTH_TOKEN, 'rotated-secret')

  // stop removes the service, its unit and its settings file.
  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${port}/health`)
  assert.ok(systemd.calls().includes('--user disable --now opute-host-agent.service'))
  assert.equal(fs.existsSync(unitPath), false)
  assert.equal(fs.existsSync(settingsPath), false)
  assert.equal(fs.existsSync(path.join(home, '.cache', 'opute', 'host-agent', 'standalone', 'daemon.json')), false)
})

test('setup runs the agent setup with sudo in the terminal and restarts the service', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-setup-home-'))
  const systemd = fakeSystemd({ linger: true })
  const sudo = fakeSudo()
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    ...systemd.env,
    PATH: `${sudo.path}${path.delimiter}${systemd.env.PATH}`,
    HOME: home,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
    OPUTE_REMOTE_AGENT_ID: 'test-setup-identity',
    MCP_AUTH_TOKEN: 'setup-secret',
  }
  await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  const before = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  const restarts = systemd.calls().filter(call => call === '--user restart opute-host-agent.service').length

  // The password goes to sudo on the terminal; the launcher never reads it.
  const { code, stdout, stderr } = await runSetup(env, 'typed-password\n')
  assert.equal(code, 0, stderr)

  const report = sudo.report()
  assert.deepEqual(report.args, [path.resolve(agent.binary), 'setup', '--user', os.userInfo().username])
  assert.equal(report.stdin, 'typed-password\n')
  assert.equal(report.identity, null)
  assert.equal(report.token, null)
  assert.match(stdout, /"incusAdmin": "fake"/)
  assert.equal(systemd.calls().filter(call => call === '--user restart opute-host-agent.service').length, restarts + 1)
  assert.match(stderr, /restarted opute-host-agent\.service/)
  const after = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  assert.equal(after.healthy, true)
  assert.notEqual(after.pid, before.pid)
  // No standing grant: setup writes nothing of its own.
  assert.deepEqual(fs.readdirSync(path.join(systemd.env.XDG_CONFIG_HOME, 'opute', 'launcher')), ['agent.env'])

  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
})

test('setup fails with the exit code of sudo and restarts nothing', { skip: process.platform !== 'linux' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-setup-home-'))
  const systemd = fakeSystemd()
  const sudo = fakeSudo()
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    ...systemd.env,
    PATH: `${sudo.path}${path.delimiter}${systemd.env.PATH}`,
    HOME: home,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
    FAKE_SUDO_EXIT: '3',
  }
  const failed = await runSetup(env)
  assert.equal(failed.code, 3)
  assert.match(failed.stderr, /setup did not finish/)
  assert.ok(sudo.called())
  assert.equal(systemd.calls().some(call => call.startsWith('--user restart')), false)
})

test('setup with no agent running says how to start one', { skip: process.platform !== 'linux' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-setup-home-'))
  const systemd = fakeSystemd()
  const sudo = fakeSudo()
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    ...systemd.env,
    PATH: `${sudo.path}${path.delimiter}${systemd.env.PATH}`,
    HOME: home,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
  }
  const done = await runSetup(env)
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stderr, /start --background/)
  assert.equal(systemd.calls().some(call => call.startsWith('--user restart')), false)
})

test('setup refuses to run as root', { skip: process.platform !== 'linux' || !canUnshareRoot() }, async () => {
  const sudo = fakeSudo()
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    PATH: `${sudo.path}${path.delimiter}${process.env.PATH}`,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
  }
  const failed = await execFileAsync('unshare', ['-r', process.execPath, indexPath, 'setup'], { env, timeout: 20_000 }).then(() => null, error => error)
  assert.ok(failed, 'setup as root should fail')
  assert.match(failed.stderr, /as yourself, without sudo/)
  assert.equal(sudo.called(), false)
})

test('a runtime directory of its own gets a unit and settings file of its own', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-service-runtime-'))
  const systemd = fakeSystemd()
  const agent = serviceAgent()
  const env = {
    ...launcherTestEnv,
    ...systemd.env,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
  }
  const name = `opute-host-agent-${serviceId(runtimeDir)}.service`
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  assert.equal(started.stdout.trim(), `http://127.0.0.1:${port}/mcp`)
  assert.equal(fs.existsSync(systemd.unit(name)), true)
  assert.equal(fs.existsSync(systemd.unit('opute-host-agent.service')), false)
  assert.equal(fs.existsSync(systemd.settings(`agent-${serviceId(runtimeDir)}.env`)), true)
  // Not lingering: the agent starts at login and stops at logout, and the
  // launcher names the command that changes that, without running it.
  assert.match(started.stderr, /loginctl enable-linger/)
  assert.equal(systemd.calls().some(call => call.includes('linger')), false)
  const status = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  assert.equal(status.mode, 'service')
  assert.equal(status.startsAtBoot, false)
  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${port}/health`)
  assert.equal(fs.existsSync(systemd.unit(name)), false)
})

test('background start refuses a unit of the same name it did not write', { skip: process.platform !== 'linux' }, async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-foreign-unit-runtime-'))
  const systemd = fakeSystemd()
  const agent = serviceAgent()
  const name = `opute-host-agent-${serviceId(runtimeDir)}.service`
  const foreign = '[Service]\nExecStart=/usr/bin/true\n'
  fs.mkdirSync(path.dirname(systemd.unit(name)), { recursive: true })
  fs.writeFileSync(systemd.unit(name), foreign)
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
        ...systemd.env,
        OPUTE_HOST_AGENT_BINARY: agent.binary,
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
        HOST_MCP_PORT: String(await freePort()),
      },
      timeout: 20_000,
    }),
    error => error.code === 1 && error.stderr.includes(systemd.unit(name)) && /did not write/.test(error.stderr)
  )
  assert.equal(fs.readFileSync(systemd.unit(name), 'utf8'), foreign)
  assert.equal(systemd.calls().some(call => /enable|restart/.test(call)), false)
})

test('a service that never answers health is removed', { skip: process.platform !== 'linux' }, async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-failing-service-runtime-'))
  const systemd = fakeSystemd()
  const agent = serviceAgent()
  const name = `opute-host-agent-${serviceId(runtimeDir)}.service`
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
        ...systemd.env,
        OPUTE_HOST_AGENT_BINARY: agent.binary,
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
        HOST_MCP_PORT: String(await freePort()),
        FAKE_EXIT: '4',
      },
      timeout: 30_000,
    }),
    error => error.code === 1 && error.stderr.includes(path.join(runtimeDir, 'daemon.log'))
  )
  assert.ok(systemd.calls().includes(`--user disable --now ${name}`))
  assert.equal(fs.existsSync(systemd.unit(name)), false)
  assert.equal(fs.existsSync(systemd.settings(`agent-${serviceId(runtimeDir)}.env`)), false)
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), false)
})

test('a setting with a line break is refused before anything is written', { skip: process.platform !== 'linux' }, async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-newline-runtime-'))
  const systemd = fakeSystemd()
  const agent = serviceAgent()
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
        ...systemd.env,
        OPUTE_HOST_AGENT_BINARY: agent.binary,
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
        HOST_MCP_PORT: String(await freePort()),
        CLOUDFLARE_ZONE_ID: 'two\nlines',
      },
      timeout: 20_000,
    }),
    error => error.code === 1 && error.stderr.includes('CLOUDFLARE_ZONE_ID') && !error.stderr.includes('two\nlines')
  )
  assert.equal(fs.existsSync(systemd.unit(`opute-host-agent-${serviceId(runtimeDir)}.service`)), false)
  assert.equal(fs.existsSync(systemd.settings(`agent-${serviceId(runtimeDir)}.env`)), false)
})

test('background start moves a daemon an earlier launcher started into the service', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-move-runtime-'))
  const agent = serviceAgent()
  const base = {
    ...launcherTestEnv,
    OPUTE_HOST_AGENT_BINARY: agent.binary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
  }
  // An earlier launcher's daemon: a process, with state that names no mode.
  await execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
    env: { ...base, ...fakeSystemd({ userManager: false }).env }, timeout: 20_000,
  })
  const statePath = path.join(runtimeDir, 'daemon.json')
  const earlier = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  delete earlier.mode
  fs.writeFileSync(statePath, JSON.stringify(earlier))

  const systemd = fakeSystemd()
  const env = { ...base, ...systemd.env }
  const moved = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 30_000 })
  assert.equal(moved.stdout.trim(), `http://127.0.0.1:${port}/mcp`)
  assert.throws(() => process.kill(earlier.pid, 0))
  const status = JSON.parse((await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 })).stdout)
  assert.equal(status.mode, 'service')
  assert.equal(status.healthy, true)
  assert.notEqual(status.pid, earlier.pid)
  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${port}/health`)
})

// A stand-in agent that answers --version and records every other start.
function versionBinary(version = '9.9.9-fake') {
  const agent = markerBinary()
  fs.writeFileSync(agent.binary, `#!/bin/sh\n[ "$*" = "--version" ] && { echo "${version}"; exit 0; }\necho "$*" > "${path.join(path.dirname(agent.binary), 'ran')}"\nexit 0\n`, { mode: 0o755 })
  return agent
}

// D66: the launcher answers its own version and the agent's without starting
// the agent, so no agent identity is needed.
for (const command of ['version', '--version']) {
  test(`${command} prints the launcher and agent versions without starting the agent`, { skip: process.platform !== 'linux' }, async () => {
    const agent = versionBinary()
    const env = { ...launcherTestEnv, OPUTE_HOST_AGENT_BINARY: agent.binary }
    delete env.OPUTE_REMOTE_AGENT_ID
    const { stdout } = await execFileAsync(process.execPath, [indexPath, command], { env, timeout: 10_000 })
    assert.equal(stdout, `@opute/host-agent ${packageVersion}\nhost-agent 9.9.9-fake\n`)
    assert.equal(agent.ran(), false)
  })
}

test('version names the launcher and fails when the agent binary cannot run', async () => {
  const env = { ...launcherTestEnv, OPUTE_HOST_AGENT_BINARY: path.join(os.tmpdir(), 'opute-missing-host-agent-binary') }
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'version'], { env, timeout: 10_000 }),
    error => error.code === 1
      && error.stdout === `@opute/host-agent ${packageVersion}\n`
      && /host-agent version unavailable/.test(error.stderr)
  )
})

test('status names the launcher version when no daemon runs', async () => {
  const env = {
    ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'opute-status-')),
    HOST_MCP_PORT: String(await freePort()),
  }
  const status = await execFileAsync(process.execPath, [indexPath, 'status'], { env, timeout: 10_000 }).catch(error => error)
  assert.equal(status.code, 1)
  const json = JSON.parse(status.stdout)
  assert.equal(json.running, false)
  assert.equal(json.launcherVersion, packageVersion)
  assert.equal(json.agentVersion, null)
})

test('start --allow-mutations creates the workload slice before the agent starts', { skip: process.platform !== 'linux' }, async () => {
  const systemd = fakeSystemd()
  const agent = markerBinary()
  const env = { ...launcherTestEnv, ...systemd.env, OPUTE_HOST_AGENT_BINARY: agent.binary }
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--allow-mutations'], { env, timeout: 20_000 })
  assert.equal(fs.readFileSync(systemd.slice, 'utf8'), WORKLOAD_SLICE_UNIT)
  assert.equal(fs.statSync(systemd.slice).mode & 0o777, 0o644)
  assert.deepEqual(systemd.calls(), [
    '--user cat opute-workload.slice',
    '--user show-environment',
    '--user daemon-reload',
    '--user cat opute-workload.slice',
  ])
  assert.match(started.stderr, new RegExp(`created ${systemd.slice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.equal(started.stdout, '')
  assert.equal(agent.ran(), true)
})

test('start --allow-mutations keeps an existing workload slice', { skip: process.platform !== 'linux' }, async () => {
  for (const where of ['config', 'elsewhere']) {
    const systemd = fakeSystemd({ elsewhere: where === 'elsewhere' })
    const stricter = '[Slice]\nMemoryMax=2G\n'
    if (where === 'config') {
      fs.mkdirSync(path.dirname(systemd.slice), { recursive: true })
      fs.writeFileSync(systemd.slice, stricter)
    }
    const agent = markerBinary()
    const env = { ...launcherTestEnv, ...systemd.env, OPUTE_HOST_AGENT_BINARY: agent.binary }
    await execFileAsync(process.execPath, [indexPath, 'start', '--allow-mutations'], { env, timeout: 20_000 })
    assert.deepEqual(systemd.calls(), ['--user cat opute-workload.slice'], where)
    assert.equal(fs.existsSync(systemd.slice) ? fs.readFileSync(systemd.slice, 'utf8') : null, where === 'config' ? stricter : null, where)
    assert.equal(agent.ran(), true, where)
  }
})

test('start --allow-mutations without a systemd user session refuses before the agent starts', { skip: process.platform !== 'linux' }, async () => {
  const systemd = fakeSystemd({ userManager: false })
  const agent = markerBinary()
  const env = { ...launcherTestEnv, ...systemd.env, OPUTE_HOST_AGENT_BINARY: agent.binary }
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background', '--allow-mutations'], { env, timeout: 20_000 }),
    error => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /systemd user session/)
      assert.match(error.stderr, /opute-workload\.slice/)
      assert.match(error.stderr, /MemoryMax=11G/)
      return true
    },
  )
  assert.equal(fs.existsSync(systemd.slice), false)
  assert.equal(agent.ran(), false)
})

test('start without --allow-mutations touches no slice', { skip: process.platform !== 'linux' }, async () => {
  const systemd = fakeSystemd()
  const agent = markerBinary()
  const env = { ...launcherTestEnv, ...systemd.env, OPUTE_HOST_AGENT_BINARY: agent.binary }
  await execFileAsync(process.execPath, [indexPath, 'start'], { env, timeout: 20_000 })
  assert.deepEqual(systemd.calls(), [])
  assert.equal(fs.existsSync(systemd.slice), false)
  assert.equal(agent.ran(), true)
})

test('background start refuses a foreign listener without overwriting daemon state', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-foreign-runtime-'))
  const foreign = http.createServer((request, response) => {
    if (request.url === '/health') response.end(JSON.stringify({ ok: true }))
    else response.end('foreign')
  })
  servers.push(foreign)
  await new Promise(resolve => foreign.listen(port, '127.0.0.1', resolve))
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
        OPUTE_HOST_AGENT_BINARY: path.join(runtimeDir, 'unused-binary'),
        HOST_MCP_PORT: String(port),
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
      },
      timeout: 10_000,
    }),
    error => error.stderr.includes(`port ${port} already in use`)
  )
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), false)
})

test('background start fails closed for a live reused PID', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-reused-pid-runtime-'))
  fs.writeFileSync(path.join(runtimeDir, 'daemon.json'), JSON.stringify({
    pid: process.pid,
    host: '127.0.0.1',
    port,
    instanceId: 'not-owned',
  }))
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
        OPUTE_HOST_AGENT_BINARY: path.join(runtimeDir, 'unused-binary'),
        HOST_MCP_PORT: String(port),
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
      },
      timeout: 10_000,
    }),
    error => error.stderr.includes('refusing to kill it')
  )
  assert.doesNotThrow(() => process.kill(process.pid, 0))
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), true)
})

test('background start clears a dead pid when the port is free', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-stale-pid-runtime-'))
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-stale-pid-binary-'))
  const fakeBinary = path.join(fakeDir, 'fake-host-agent.js')
  fs.writeFileSync(fakeBinary, `#!/usr/bin/env node
const http = require('node:http')
const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.end(JSON.stringify({ ok: true, localInstanceId: process.env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID || null }))
    return
  }
  response.end('{}')
})
server.listen(Number(process.env.HOST_MCP_PORT), process.env.HOST_MCP_BIND_HOST)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`, { mode: 0o700 })
  fs.writeFileSync(path.join(runtimeDir, 'daemon.json'), JSON.stringify({
    pid: 2_147_483_646,
    host: '127.0.0.1',
    port,
    instanceId: 'dead-stale',
  }))
  const env = {
    ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
    OPUTE_HOST_AGENT_BINARY: fakeBinary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    OPUTE_STANDALONE_STATE_DIR: path.join(runtimeDir, 'state'),
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
  }
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  assert.equal(started.stdout.trim(), `http://127.0.0.1:${port}/mcp`)
  const state = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'daemon.json'), 'utf8'))
  assert.notEqual(state.pid, 2_147_483_646)
  assert.equal(typeof state.instanceId, 'string')
  assert.notEqual(state.instanceId, 'dead-stale')
  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${port}/health`)
})

test('background start refuses a dead pid when a foreign listener holds the port', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-stale-foreign-runtime-'))
  fs.writeFileSync(path.join(runtimeDir, 'daemon.json'), JSON.stringify({
    pid: 2_147_483_645,
    host: '127.0.0.1',
    port,
    instanceId: 'dead-stale',
  }))
  const foreign = http.createServer((request, response) => {
    if (request.url === '/health') response.end(JSON.stringify({ ok: true }))
    else response.end('foreign')
  })
  servers.push(foreign)
  await new Promise(resolve => foreign.listen(port, '127.0.0.1', resolve))
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
      env: {
        ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
        OPUTE_HOST_AGENT_BINARY: path.join(runtimeDir, 'unused-binary'),
        HOST_MCP_PORT: String(port),
        OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
      },
      timeout: 10_000,
    }),
    error => error.stderr.includes(`port ${port} already in use`)
  )
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), false)
})

test('stop refuses a live reused PID without ownership', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-stop-reused-runtime-'))
  fs.writeFileSync(path.join(runtimeDir, 'daemon.json'), JSON.stringify({
    pid: process.pid,
    host: '127.0.0.1',
    port,
    instanceId: 'not-owned',
  }))
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'stop'], {
      env: { ...launcherTestEnv, ...fakeSystemd({ userManager: false }).env, HOST_MCP_PORT: String(port), OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir },
      timeout: 10_000,
    }),
    error => error.stderr.includes('refusing to kill it')
  )
  assert.doesNotThrow(() => process.kill(process.pid, 0))
  assert.equal(fs.existsSync(path.join(runtimeDir, 'daemon.json')), true)
})

test('background start uses stored owned endpoint when daemon state points at another port', { skip: process.platform !== 'linux' }, async () => {
  const ownedPort = await freePort()
  const requestedPort = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-state-port-runtime-'))
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-state-port-binary-'))
  const fakeBinary = path.join(fakeDir, 'fake-host-agent.js')
  fs.writeFileSync(fakeBinary, `#!/usr/bin/env node
const http = require('node:http')
const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.end(JSON.stringify({ ok: true, localInstanceId: process.env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID || null }))
    return
  }
  response.end('{}')
})
server.listen(Number(process.env.HOST_MCP_PORT), process.env.HOST_MCP_BIND_HOST)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`, { mode: 0o700 })
  const env = {
    ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
    OPUTE_HOST_AGENT_BINARY: fakeBinary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    OPUTE_STANDALONE_STATE_DIR: path.join(runtimeDir, 'state'),
    HOST_MCP_PORT: String(ownedPort),
    HOST_MCP_BIND_HOST: '127.0.0.1',
  }
  const started = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  assert.equal(started.stdout.trim(), `http://127.0.0.1:${ownedPort}/mcp`)
  const firstState = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'daemon.json'), 'utf8'))
  const again = await execFileAsync(process.execPath, [indexPath, 'start', '--background'], {
    env: { ...env, HOST_MCP_PORT: String(requestedPort) },
    timeout: 20_000,
  })
  assert.equal(again.stdout.trim(), `http://127.0.0.1:${ownedPort}/mcp`)
  const secondState = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'daemon.json'), 'utf8'))
  assert.equal(secondState.pid, firstState.pid)
  assert.equal(secondState.port, ownedPort)
  await execFileAsync(process.execPath, [indexPath, 'stop'], { env, timeout: 15_000 })
  await waitForClosed(`http://127.0.0.1:${ownedPort}/health`)
})

test('background start fails closed when a foreign listener claims the port after preflight', { skip: process.platform !== 'linux' }, async () => {
  const port = await freePort()
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-port-race-runtime-'))
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-port-race-binary-'))
  const fakeBinary = path.join(fakeDir, 'fake-host-agent.js')
  const raceMarker = path.join(runtimeDir, 'race-ready')
  fs.writeFileSync(fakeBinary, `#!/usr/bin/env node
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const marker = process.env.RACE_MARKER
fs.writeFileSync(marker, 'ready')
const deadline = Date.now() + 5000
const wait = () => {
  const probe = net.createConnection({ host: process.env.HOST_MCP_BIND_HOST, port: Number(process.env.HOST_MCP_PORT) })
  probe.once('connect', () => {
    probe.destroy()
    process.exit(2)
  })
  probe.once('error', () => {
    if (Date.now() > deadline) process.exit(3)
    setTimeout(wait, 50)
  })
}
wait()
`, { mode: 0o700 })
  const env = {
    ...launcherTestEnv,
    ...fakeSystemd({ userManager: false }).env,
    OPUTE_HOST_AGENT_BINARY: fakeBinary,
    OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR: runtimeDir,
    OPUTE_STANDALONE_STATE_DIR: path.join(runtimeDir, 'state'),
    HOST_MCP_PORT: String(port),
    HOST_MCP_BIND_HOST: '127.0.0.1',
    RACE_MARKER: raceMarker,
  }
  const startPromise = execFileAsync(process.execPath, [indexPath, 'start', '--background'], { env, timeout: 20_000 })
  const raceDeadline = Date.now() + 5000
  while (!fs.existsSync(raceMarker) && Date.now() < raceDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const foreign = http.createServer((_request, response) => {
    response.end(JSON.stringify({ ok: true }))
  })
  servers.push(foreign)
  await new Promise((resolve, reject) => {
    foreign.once('error', reject)
    foreign.listen(port, '127.0.0.1', resolve)
  })
  await assert.rejects(
    startPromise,
    error => /failed to start standalone agent|port .+ already in use|child process exited/.test(error.stderr)
  )
  assert.equal(await new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${port}/health`, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode === 200))
    })
    req.on('error', () => resolve(false))
  }), true)
})

test('native Windows fails before attempting an artifact download', { skip: process.platform !== 'win32' }, async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [indexPath, 'start'], {
      env: { ...launcherTestEnv, OPUTE_HOST_AGENT_RELEASE_BASE_URL: 'http://127.0.0.1:1' },
      timeout: 10_000,
    }),
    error => error.stderr.includes('native Windows is not supported')
  )
})

test('the packed npm tarball launches the verified binary', { skip: process.platform !== 'linux' }, async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-packed-'))
  await execFileAsync('npm', ['pack', '--pack-destination', packageDir], { cwd: __dirname, timeout: 30_000 })
  const tarball = path.join(packageDir, `opute-host-agent-${packageVersion}.tgz`)
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opute-packed-install-'))
  await execFileAsync('npm', ['install', '--ignore-scripts', '--prefix', installDir, tarball], { timeout: 30_000 })
  const entry = path.join(installDir, 'node_modules', '@opute', 'host-agent', 'index.js')
  const binary = Buffer.from('#!/bin/sh\nexit 0\n')
  const archive = zlib.gzipSync(binary)
  const checksum = crypto.createHash('sha256').update(archive).digest('hex')
  let requests = 0
  const server = http.createServer((request, response) => {
    if (request.url.endsWith('/host-agent-linux-x64.gz')) {
      requests++
      response.end(archive)
      return
    }
    response.writeHead(404)
    response.end()
  })
  servers.push(server)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await execFileAsync(process.execPath, [entry, 'start'], {
    env: {
      ...launcherTestEnv,
      OPUTE_HOST_AGENT_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'opute-packed-cache-')),
      OPUTE_HOST_AGENT_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
      OPUTE_HOST_AGENT_SHA256: checksum,
    },
    timeout: 10_000,
  })
  assert.equal(requests, 1)
})
