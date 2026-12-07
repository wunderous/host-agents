#!/usr/bin/env node

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const zlib = require('node:zlib')
const { spawn, spawnSync } = require('node:child_process')

const packageVersion = require('./package.json').version
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
const MAX_BINARY_BYTES = 256 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 15_000
const LOCK_TIMEOUT_MS = 30_000
const HEALTH_WAIT_MS = 15_000

// D56: the agent runs changes in this user slice and, under its default
// fail-closed enforcement, refuses them until the slice has limits. This is
// the text the agent's reconcile_host_resource_policy renders for it
// (opute-host-resource-policy.v2).
const WORKLOAD_SLICE = 'opute-workload.slice'
const WORKLOAD_SLICE_UNIT = '[Unit]\nDescription=Opute killable workload slice (opute-host-resource-policy.v2)\n\n[Slice]\nMemoryHigh=10G\nMemoryMax=11G\nMemorySwapMax=1G\nCPUQuota=600%\nCPUWeight=100\nTasksMax=4096\n'

// D68: with a user manager, a background start runs the agent as a user
// unit, so it outlives the session that ran the launcher, and starts at
// login, or at boot for a user who lingers. The unit reads the agent's
// settings from a 0600 file, and carries this marker: the launcher rewrites
// or removes only a unit that starts with it.
const SERVICE_MARKER = '# Written by @opute/host-agent; "npx @opute/host-agent stop" removes it.'
// Q3: the settings file holds the agent's own settings, never the whole
// shell; HOME, XDG_RUNTIME_DIR and the bus come from the user manager.
const SERVICE_ENV_PREFIXES = ['OPUTE_', 'HOST_', 'CLOUDFLARE_', 'TAILSCALE_', 'OLLAMA_']
const SERVICE_ENV_NAMES = new Set(['MCP_AUTH_TOKEN', 'PATH', 'TMPDIR',
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap(name => [name, name.toLowerCase()])])

function systemctlUser(...args) {
  const result = spawnSync('systemctl', ['--user', ...args], { stdio: 'ignore', timeout: 15_000 })
  return result.status === 0
}

function configHome() {
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

// Before a start with --allow-mutations: keep any slice systemd already
// loads, otherwise write the agent's own and reload the user manager.
function ensureWorkloadSlice() {
  if (systemctlUser('cat', WORKLOAD_SLICE)) return
  const dir = path.join(configHome(), 'systemd', 'user')
  const file = path.join(dir, WORKLOAD_SLICE)
  if (!systemctlUser('show-environment')) {
    throw new Error(`--allow-mutations needs a systemd user session: the agent runs changes in ${WORKLOAD_SLICE} and refuses them until it exists. Start from a login session, or create ${file} with:\n\n${WORKLOAD_SLICE_UNIT}\nthen run: systemctl --user daemon-reload`)
  }
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.writeFileSync(file, WORKLOAD_SLICE_UNIT, { mode: 0o644, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!systemctlUser('daemon-reload') || !systemctlUser('cat', WORKLOAD_SLICE)) {
    throw new Error(`systemd did not load ${file}; check it with: systemctl --user cat ${WORKLOAD_SLICE}`)
  }
  console.error(`created ${file}: resource limits for the agent's changes (edit it to lower them)`)
}

function targetName() {
  const platform = process.platform
  const arch = process.arch
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64'
  if (platform === 'win32') {
    throw new Error('native Windows is not supported by the Incus host agent; run the Linux binary inside WSL and point your MCP client at http://127.0.0.1:3014/mcp')
  }
  throw new Error(`unsupported local host-agent target: ${platform}/${arch}; supported targets are Linux x64 and arm64 (Windows via WSL)`)
}

function request(url, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error('too many artifact redirects'))
  return new Promise((resolve, reject) => {
    let parsed
    try { parsed = new URL(url) } catch { reject(new Error(`invalid artifact URL: ${url}`)); return }
    const transport = parsed.protocol === 'http:' ? http : parsed.protocol === 'https:' ? https : null
    if (!transport) { reject(new Error(`unsupported artifact URL protocol: ${parsed.protocol}`)); return }
    const req = transport.get(parsed, { headers: { 'User-Agent': '@opute/host-agent' } }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume()
        resolve(request(new URL(response.headers.location, parsed).toString(), redirects + 1))
        return
      }
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`host-agent download failed: HTTP ${response.statusCode}`))
        return
      }
      const declared = Number(response.headers['content-length'] || 0)
      if (declared > MAX_ARCHIVE_BYTES) {
        response.resume()
        reject(new Error('host-agent download exceeds the maximum artifact size'))
        return
      }
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > MAX_ARCHIVE_BYTES) {
          req.destroy(new Error('host-agent download exceeds the maximum artifact size'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => resolve(Buffer.concat(chunks)))
      response.on('error', reject)
    })
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('host-agent download timed out')))
    req.on('error', reject)
  })
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

async function withCacheLock(lockPath, fn) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      fs.mkdirSync(lockPath, { recursive: false, mode: 0o700 })
      try { return await fn() } finally { fs.rmSync(lockPath, { recursive: true, force: true }) }
    } catch (error) {
      if (error && error.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw new Error('timed out waiting for another host-agent download')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

function readCacheMarker(markerPath, binaryPath, expected) {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    if (marker.archiveSha256 !== expected) return false
    const binary = fs.readFileSync(binaryPath)
    if (binary.length === 0 || binary.length > MAX_BINARY_BYTES) return false
    return marker.binarySha256 === sha256(binary)
  } catch {
    return false
  }
}

async function resolveBinary() {
  if (process.env.OPUTE_HOST_AGENT_BINARY) return process.env.OPUTE_HOST_AGENT_BINARY
  const target = targetName()
  const cacheDir = process.env.OPUTE_HOST_AGENT_CACHE_DIR || path.join(os.homedir(), '.cache', 'opute', 'host-agent')
  const binaryName = `host-agent-${target}`
  const binaryPath = path.join(cacheDir, packageVersion, binaryName)
  const markerPath = `${binaryPath}.verified.json`
  const lockPath = path.join(cacheDir, `${packageVersion}.lock`)
  const base = (process.env.OPUTE_HOST_AGENT_RELEASE_BASE_URL || 'https://github.com/wunderous/host-agents/releases/download').replace(/\/$/, '')
  const artifactName = `host-agent-${target}.gz`
  const expected = process.env.OPUTE_HOST_AGENT_SHA256
    ? process.env.OPUTE_HOST_AGENT_SHA256.toLowerCase().trim()
    : await resolveChecksum(base, artifactName)
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('OPUTE_HOST_AGENT_SHA256 must be a 64-character hexadecimal SHA-256')

  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })

  return withCacheLock(lockPath, async () => {
    if (readCacheMarker(markerPath, binaryPath, expected)) return binaryPath
    const archive = await request(`${base}/v${packageVersion}/${artifactName}`)
    const actualArchive = sha256(archive)
    if (actualArchive !== expected) throw new Error('host-agent artifact checksum mismatch')
    let binary
    try { binary = zlib.gunzipSync(archive) } catch { throw new Error('host-agent artifact is not valid gzip') }
    if (binary.length === 0 || binary.length > MAX_BINARY_BYTES) throw new Error('host-agent binary exceeds the maximum size')
    fs.mkdirSync(path.dirname(binaryPath), { recursive: true, mode: 0o700 })
    const temporary = `${binaryPath}.download-${process.pid}-${Date.now()}`
    const temporaryMarker = `${markerPath}.download-${process.pid}-${Date.now()}`
    try {
      fs.writeFileSync(temporary, binary, { mode: 0o700 })
      fs.writeFileSync(temporaryMarker, JSON.stringify({ archiveSha256: expected, binarySha256: sha256(binary) }) + '\n', { mode: 0o600 })
      fs.renameSync(temporary, binaryPath)
      fs.renameSync(temporaryMarker, markerPath)
    } catch (error) {
      fs.rmSync(temporary, { force: true })
      fs.rmSync(temporaryMarker, { force: true })
      throw error
    }
    return binaryPath
  })
}

async function resolveChecksum(base, artifactName) {
  const manifestUrl = process.env.OPUTE_HOST_AGENT_CHECKSUM_URL || `${base}/v${packageVersion}/SHA256SUMS`
  const manifest = (await request(manifestUrl)).toString('utf8')
  for (const line of manifest.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+[* ]?(.+)$/i)
    if (match && path.basename(match[2]) === artifactName) return match[1].toLowerCase()
  }
  throw new Error(`release checksum manifest does not contain ${artifactName}`)
}

function runtimeDir() {
  return process.env.OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR
    || path.join(os.homedir(), '.cache', 'opute', 'host-agent', 'standalone')
}

function daemonStatePath() {
  return path.join(runtimeDir(), 'daemon.json')
}

function bindHost() {
  return (process.env.HOST_MCP_BIND_HOST || '127.0.0.1').trim() || '127.0.0.1'
}

function mcpPort() {
  const raw = (process.env.HOST_MCP_PORT || '3014').trim()
  const port = Number(raw)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid HOST_MCP_PORT ${JSON.stringify(raw)}`)
  }
  return port
}

function mcpUrl(host = bindHost(), port = mcpPort()) {
  return `http://${host}:${port}/mcp`
}

function healthUrl(host = bindHost(), port = mcpPort()) {
  return `http://${host}:${port}/health`
}

function readDaemonState() {
  try {
    const raw = fs.readFileSync(daemonStatePath(), 'utf8')
    const state = JSON.parse(raw)
    if (!state || typeof state !== 'object' || !Number.isInteger(state.pid)) {
      return null
    }
    return state
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error instanceof SyntaxError)) {
      return null
    }
    throw error
  }
}

function writeDaemonState(state) {
  fs.mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 })
  fs.writeFileSync(daemonStatePath(), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
}

function clearDaemonState() {
  fs.rmSync(daemonStatePath(), { force: true })
}

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readHealth(url, timeoutMs = 2000) {
  return new Promise(resolve => {
    const req = http.get(url, { timeout: timeoutMs }, response => {
      const chunks = []
      response.on('data', chunk => { chunks.push(chunk) })
      response.on('end', () => {
        if (response.statusCode !== 200) {
          resolve(null)
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

async function probeHealth(url, timeoutMs = 2000) {
  const payload = await readHealth(url, timeoutMs)
  return payload?.ok === true
}

async function probeOwnedHealth(url, instanceId, timeoutMs = 2000) {
  const payload = await readHealth(url, timeoutMs)
  return payload?.ok === true && payload.localInstanceId === instanceId
}

function probeTcp(host, port, timeoutMs = 500) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.setTimeout(timeoutMs)
  })
}

async function waitForHealth(url, timeoutMs = HEALTH_WAIT_MS, failure = null) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const earlyFailure = typeof failure === 'function' ? failure() : null
    if (earlyFailure) throw new Error(earlyFailure)
    if (await probeHealth(url)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for health at ${url}`)
}

async function waitForOwnedHealth(url, instanceId, timeoutMs = HEALTH_WAIT_MS, failure = null) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const earlyFailure = typeof failure === 'function' ? failure() : null
    if (earlyFailure) throw new Error(earlyFailure)
    if (await probeOwnedHealth(url, instanceId)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for owned health at ${url}`)
}

function buildAgentEnv(instanceId = '') {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('OPUTE_') || key === 'MCP_AUTH_TOKEN') {
      // Keep launcher-only, auth, identity, and standalone-safe vars.
      // Other OPUTE_* values are stripped so a Platform-enrolled shell cannot
      // leak enrollment secrets into a local standalone process.
      if (
        key === 'MCP_AUTH_TOKEN'
        || key === 'OPUTE_REMOTE_AGENT_ID'
        || key === 'OPUTE_HOST_AGENT_BINARY'
        || key === 'OPUTE_HOST_AGENT_CACHE_DIR'
        || key === 'OPUTE_HOST_AGENT_RELEASE_BASE_URL'
        || key === 'OPUTE_HOST_AGENT_CHECKSUM_URL'
        || key === 'OPUTE_HOST_AGENT_SHA256'
        || key === 'OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR'
        || key === 'OPUTE_STANDALONE_STATE_DIR'
        // Q7 (D68): a second agent, such as the published-package canary,
        // keeps its instance lock apart from the user's own agent.
        || key === 'OPUTE_HOST_AGENT_INSTANCE_ROOT'
        || key === 'OPUTE_STANDALONE_ALLOW_INSECURE_DOWNLOADS'
        || key === 'OPUTE_INFRA_PROVIDER_ID'
      ) {
        continue
      }
      delete env[key]
    }
  }
  if (instanceId) env.OPUTE_LOCAL_HOST_AGENT_INSTANCE_ID = instanceId
  env.HOST_MCP_BIND_HOST = bindHost()
  env.HOST_MCP_PORT = String(mcpPort())
  if (!env.OPUTE_INFRA_PROVIDER_ID) env.OPUTE_INFRA_PROVIDER_ID = 'incus'
  requireCanonicalAgentID(env)
  return env
}

function requireCanonicalAgentID(env = process.env) {
  if (!String(env.OPUTE_REMOTE_AGENT_ID || '').trim()) {
    throw new Error('OPUTE_REMOTE_AGENT_ID is required; set one explicit opaque canonical id before starting the Host Agent')
  }
}

// D66: what the agent binary says with --version, which it answers before
// it reads any setting; null when it cannot run.
function agentVersion(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH || '' } })
  const version = result.status === 0 ? String(result.stdout).trim() : ''
  return version || null
}

// Q6: one service per runtime directory. The default directory owns the
// plain names; a directory set by OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR (a
// test's, a canary's) gets its own, so it never touches the user's agent.
function serviceNames() {
  const custom = process.env.OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR
  const id = custom ? `-${sha256(path.resolve(custom)).slice(0, 8)}` : ''
  const unit = `opute-host-agent${id}.service`
  return {
    unit,
    unitPath: path.join(configHome(), 'systemd', 'user', unit),
    settingsPath: path.join(configHome(), 'opute', 'launcher', `agent${id}.env`),
  }
}

function readFileOrNull(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function ownsUnit(names) {
  const unit = readFileOrNull(names.unitPath)
  return unit !== null && unit.startsWith(`${SERVICE_MARKER}\n`)
}

// systemd's own quoting: a quoted word with \ and " escaped, and its
// specifier (%) and variable ($) characters doubled.
function unitWord(value) {
  return `"${unitPath(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$')}"`
}

function unitPath(value) {
  return String(value).replace(/%/g, '%%')
}

function serviceUnit(binary, passthroughArgs, names, logPath) {
  return [
    SERVICE_MARKER,
    '[Unit]',
    `Description=Opute Host Agent (@opute/host-agent ${packageVersion})`,
    '',
    '[Service]',
    `EnvironmentFile=${unitPath(names.settingsPath)}`,
    `ExecStart=${[path.resolve(binary), '--transport=http', ...passthroughArgs].map(unitWord).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=2',
    `StandardOutput=append:${unitPath(logPath)}`,
    `StandardError=append:${unitPath(logPath)}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

function serviceSettings(env) {
  const lines = []
  for (const key of Object.keys(env).sort()) {
    if (!SERVICE_ENV_NAMES.has(key) && !SERVICE_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) continue
    const value = String(env[key])
    if (/[\r\n]/.test(value)) {
      throw new Error(`${key} contains a line break, which the agent service's settings file cannot hold; nothing was written`)
    }
    lines.push(`${key}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
  }
  return lines.join('\n') + '\n'
}

// Written whole and renamed into place, so the mode holds for a file that
// already existed and a reader never sees half of it.
function writeFileAtomic(file, content, mode) {
  const temporary = `${file}.write-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(temporary, content, { mode })
    fs.chmodSync(temporary, mode)
    fs.renameSync(temporary, file)
  } catch (error) {
    fs.rmSync(temporary, { force: true })
    throw error
  }
}

function mainPid(unit) {
  const result = spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit], { encoding: 'utf8', timeout: 15_000 })
  const pid = result.status === 0 ? Number(String(result.stdout).trim()) : 0
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

// Q4: lingering is the user's choice; the launcher only reads it.
function lingers() {
  const result = spawnSync('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], { encoding: 'utf8', timeout: 15_000 })
  return result.status === 0 && String(result.stdout).trim() === 'yes'
}

function removeService(names) {
  systemctlUser('disable', '--now', names.unit)
  fs.rmSync(names.unitPath, { force: true })
  fs.rmSync(names.settingsPath, { force: true })
  systemctlUser('daemon-reload')
  clearDaemonState()
}

async function stopProcess(pid) {
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && isPidRunning(pid)) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (isPidRunning(pid)) process.kill(pid, 'SIGKILL')
}

function printUsage() {
  console.log(`Usage: opute-host-agent <command>

Commands:
  start [--background|-d] [--allow-mutations]
                           Start standalone Streamable HTTP MCP (default: foreground).
                           --background runs it as the systemd user service
                           opute-host-agent.service, which outlives this session and
                           starts at login (at boot when you linger: loginctl
                           enable-linger); without a user session it runs as a
                           process that stops with this session.
                           --allow-mutations lets MCP_AUTH_TOKEN run tools that change
                           the host; without it the agent is read-only. It also
                           creates ~/.config/systemd/user/opute-workload.slice
                           (the limits changes run under) unless one exists.
  setup                    Prepare this host once, as yourself: installs Incus and
                           podman with sudo, which asks for your password, adds you to
                           incus-admin, and restarts the background agent so it can
                           use Incus at once. Safe to run again; leaves no sudo grant.
  stop                     Stop the background agent; removes its service
  status                   Show daemon/listener status, MCP URL, versions, and
                           whether it runs as a service that starts at boot
  url                      Print the MCP URL (http://127.0.0.1:3014/mcp by default)
  version, --version       Print the launcher and agent versions

Environment:
  HOST_MCP_PORT            Listen port (default 3014)
  HOST_MCP_BIND_HOST       Bind host (default 127.0.0.1)
  OPUTE_REMOTE_AGENT_ID    Required explicit opaque canonical agent id
  MCP_AUTH_TOKEN           Bearer token required by /mcp when set
  OPUTE_HOST_AGENT_BINARY  Use a local binary instead of downloading a release

MCP client config (include Authorization when MCP_AUTH_TOKEN is set):
  {
    "type": "http",
    "url": "http://127.0.0.1:3014/mcp",
    "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
  }
`)
}

async function startForeground(binary, passthroughArgs) {
  const host = bindHost()
  const port = mcpPort()
  const url = mcpUrl(host, port)
  console.error(`starting standalone Streamable HTTP MCP at ${url}`)
  const child = spawn(binary, ['--transport=http', ...passthroughArgs], {
    stdio: 'inherit',
    env: buildAgentEnv(),
  })
  let exiting = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { if (!exiting) child.kill(signal) })
  }
  return await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      exiting = true
      resolve(code ?? (signal ? 1 : 0))
    })
  })
}

// D68: the agent as a user service. An unchanged start of a healthy service
// changes nothing; otherwise the unit and settings are rewritten and the
// service restarts, which is also how a newer launcher upgrades it.
async function startService(binary, passthroughArgs) {
  const names = serviceNames()
  if (readFileOrNull(names.unitPath) !== null && !ownsUnit(names)) {
    throw new Error(`${names.unitPath} exists and this launcher did not write it; remove or rename it, or set OPUTE_LOCAL_HOST_AGENT_RUNTIME_DIR to run another agent`)
  }
  const existing = readDaemonState()
  const host = bindHost()
  const port = mcpPort()
  const url = mcpUrl(host, port)
  const health = healthUrl(host, port)
  const logPath = path.join(runtimeDir(), 'daemon.log')
  const instanceId = existing?.mode === 'service' && existing.instanceId ? existing.instanceId : crypto.randomUUID()
  const settings = serviceSettings(buildAgentEnv(instanceId))
  const unit = serviceUnit(binary, passthroughArgs, names, logPath)
  const active = systemctlUser('is-active', names.unit)

  if (active && existing?.mode === 'service' && readFileOrNull(names.unitPath) === unit
    && readFileOrNull(names.settingsPath) === settings && await probeOwnedHealth(health, instanceId)) {
    console.log(url)
    lingerHint(names)
    return 0
  }
  // Q5: a daemon an earlier start ran as a process moves into the service,
  // once this launcher proves it owns it.
  if (existing && existing.mode !== 'service' && isPidRunning(existing.pid)) {
    const existingHost = existing.host || host
    const existingPort = existing.port || port
    if (!existing.instanceId || !(await probeOwnedHealth(healthUrl(existingHost, existingPort), existing.instanceId))) {
      throw new Error(`cannot prove daemon ownership for live pid ${existing.pid} at ${mcpUrl(existingHost, existingPort)}; refusing to kill it`)
    }
    await stopProcess(existing.pid)
    console.error(`stopped the agent a background start ran as a process (pid ${existing.pid}); it now runs as ${names.unit}`)
  }
  if (existing && !active) clearDaemonState()
  if (!active && await probeTcp(host, port)) {
    throw new Error(`port ${port} already in use by another process; stop it or set HOST_MCP_PORT`)
  }

  const agent = agentVersion(binary)
  fs.mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.dirname(names.settingsPath), { recursive: true, mode: 0o700 })
  fs.chmodSync(path.dirname(names.settingsPath), 0o700)
  writeFileAtomic(names.settingsPath, settings, 0o600)
  fs.mkdirSync(path.dirname(names.unitPath), { recursive: true })
  writeFileAtomic(names.unitPath, unit, 0o644)
  const state = { mode: 'service', unit: names.unit, host, port, instanceId, logPath, agentVersion: agent }
  try {
    if (!systemctlUser('daemon-reload') || !systemctlUser('enable', names.unit) || !systemctlUser('restart', names.unit)) {
      throw new Error(`systemctl --user could not enable and start ${names.unit}`)
    }
    writeDaemonState({ ...state, pid: mainPid(names.unit), startedAt: new Date().toISOString() })
    await waitForOwnedHealth(health, instanceId, HEALTH_WAIT_MS, () => (
      systemctlUser('is-active', names.unit) ? null : `${names.unit} stopped before it answered health`
    ))
  } catch (error) {
    removeService(names)
    throw new Error(`failed to start the agent service: ${error.message}; its output is in ${logPath}`)
  }
  writeDaemonState({ ...state, pid: mainPid(names.unit), startedAt: new Date().toISOString() })
  console.log(url)
  lingerHint(names)
  return 0
}

function lingerHint(names) {
  if (lingers()) return
  console.error(`${names.unit} starts when you log in and stops when your last session ends; to keep it running without a login and start it at boot, run: loginctl enable-linger`)
}

async function startBackground(binary, passthroughArgs) {
  const existing = readDaemonState()
  if (existing?.mode === 'service') {
    throw new Error(`the agent runs as the user service ${existing.unit}, which this session's user manager cannot reach; stop it from a login session first`)
  }
  if (existing && isPidRunning(existing.pid)) {
    const existingHost = existing.host || bindHost()
    const existingPort = existing.port || mcpPort()
    const existingUrl = mcpUrl(existingHost, existingPort)
    const existingHealth = healthUrl(existingHost, existingPort)
    if (existing.instanceId && await probeOwnedHealth(existingHealth, existing.instanceId)) {
      console.log(existingUrl)
      return 0
    }
    throw new Error(`cannot prove daemon ownership for live pid ${existing.pid} at ${existingUrl}; refusing to kill it`)
  }
  if (existing) clearDaemonState()
  const host = bindHost()
  const port = mcpPort()
  const url = mcpUrl(host, port)
  const health = healthUrl(host, port)
  if (await probeTcp(host, port)) {
    throw new Error(`port ${port} already in use by another process; stop it or set HOST_MCP_PORT`)
  }
  const instanceId = crypto.randomUUID()
  fs.mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 })
  const logPath = path.join(runtimeDir(), 'daemon.log')
  const logFd = fs.openSync(logPath, 'a')
  const child = spawn(binary, ['--transport=http', ...passthroughArgs], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: buildAgentEnv(instanceId),
  })
  let spawnError = null
  let childExit = null
  child.once('error', error => { spawnError = error })
  child.once('exit', (code, signal) => { childExit = { code, signal } })
  child.unref()
  fs.closeSync(logFd)
  writeDaemonState({
    mode: 'process',
    pid: child.pid,
    host,
    port,
    instanceId,
    startedAt: new Date().toISOString(),
    logPath,
    agentVersion: agentVersion(binary),
  })
  try {
    await waitForOwnedHealth(health, instanceId, HEALTH_WAIT_MS, () => {
      if (spawnError) return `child process failed: ${spawnError.message}`
      if (childExit) return `child process exited before health (code=${childExit.code}, signal=${childExit.signal || 'none'})`
      return null
    })
  } catch (error) {
    try { process.kill(child.pid, 'SIGTERM') } catch { /* ignore */ }
    clearDaemonState()
    throw new Error(`failed to start standalone agent: ${error.message}`)
  }
  console.log(url)
  return 0
}

async function cmdStop() {
  const state = readDaemonState()
  const names = serviceNames()
  if (state?.mode === 'service' || (!state && ownsUnit(names))) {
    if (!ownsUnit(names)) {
      clearDaemonState()
      console.error('standalone agent is not running')
      return 0
    }
    removeService(names)
    console.error(`stopped and removed ${names.unit}`)
    return 0
  }
  if (!state || !isPidRunning(state.pid)) {
    clearDaemonState()
    console.error('standalone agent is not running')
    return 0
  }
  const host = state.host || bindHost()
  const port = state.port || mcpPort()
  if (!state.instanceId || !(await probeOwnedHealth(healthUrl(host, port), state.instanceId))) {
    throw new Error(`cannot prove daemon ownership for live pid ${state.pid}; refusing to kill it`)
  }
  await stopProcess(state.pid)
  clearDaemonState()
  console.error(`stopped standalone agent (pid ${state.pid})`)
  return 0
}

async function cmdStatus() {
  const state = readDaemonState()
  const host = state?.host || bindHost()
  const port = state?.port || mcpPort()
  const url = mcpUrl(host, port)
  const health = healthUrl(host, port)
  const service = state?.mode === 'service'
  const running = service ? systemctlUser('is-active', state.unit) : state ? isPidRunning(state.pid) : false
  const healthy = state?.instanceId
    ? await probeOwnedHealth(health, state.instanceId)
    : false
  console.log(JSON.stringify({
    running,
    healthy,
    pid: running ? (service ? mainPid(state.unit) : state.pid) : null,
    url,
    health,
    launcherVersion: packageVersion,
    agentVersion: running ? state.agentVersion || null : null,
    mode: running ? (service ? 'service' : 'process') : null,
    startsAtBoot: running && service && systemctlUser('is-enabled', state.unit) && lingers(),
  }))
  return running && healthy ? 0 : 1
}

// D69: the host's privileged steps, run once by the user with their own
// password. sudo asks on this terminal; the launcher never sees the password,
// gives the agent's setup no identity or token, and leaves no standing grant.
async function cmdSetup() {
  if (process.getuid && process.getuid() === 0) {
    throw new Error('run `npx @opute/host-agent setup` as yourself, without sudo: it asks for your password itself, and sets up the user who runs it')
  }
  const binary = path.resolve(await resolveBinary())
  const user = os.userInfo().username
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key === 'MCP_AUTH_TOKEN' || key === 'OPUTE_REMOTE_AGENT_ID') delete env[key]
  }
  console.error(`installing Incus and podman for ${user}; sudo asks for your password`)
  const result = spawnSync('sudo', [binary, 'setup', '--user', user], { stdio: 'inherit', env })
  if (result.status !== 0) {
    const why = result.error ? result.error.message : `sudo exit ${result.status ?? result.signal}`
    console.error(`setup did not finish (${why}); nothing was restarted, and running setup again is safe`)
    return result.status || 1
  }
  const state = readDaemonState()
  const names = serviceNames()
  if (state?.mode === 'service' && ownsUnit(names) && systemctlUser('is-active', names.unit)) {
    const host = state.host || bindHost()
    const port = state.port || mcpPort()
    if (!systemctlUser('restart', names.unit)) throw new Error(`setup finished, but systemctl --user could not restart ${names.unit}`)
    await waitForOwnedHealth(healthUrl(host, port), state.instanceId, HEALTH_WAIT_MS, () => (
      systemctlUser('is-active', names.unit) ? null : `${names.unit} stopped before it answered health`
    ))
    writeDaemonState({ ...state, pid: mainPid(names.unit), startedAt: new Date().toISOString() })
    console.error(`restarted ${names.unit}; the agent can use Incus now, with no logout`)
  } else if (state && state.mode !== 'service' && isPidRunning(state.pid)) {
    // Q8: a process agent already has the socket entry setup granted.
    console.error('the running agent can use Incus now; start it again with `npx @opute/host-agent start --background` to pick up anything else')
  } else {
    console.error('the host is ready; start the agent with `npx @opute/host-agent start --background`')
  }
  return 0
}

async function cmdVersion() {
  console.log(`@opute/host-agent ${packageVersion}`)
  const binary = await resolveBinary()
  const version = agentVersion(binary)
  if (!version) throw new Error(`host-agent version unavailable: ${binary} --version did not answer`)
  console.log(`host-agent ${version}`)
  return 0
}

async function cmdUrl() {
  const state = readDaemonState()
  const host = state?.host || bindHost()
  const port = state?.port || mcpPort()
  console.log(mcpUrl(host, port))
  return 0
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === '--version') return cmdVersion()
  // Backward-compatible: bare invocation with no args starts foreground (tests + local use).
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'start'
  const rest = command === argv[0] ? argv.slice(1) : argv

  if (command === 'help' || command === '--help' || command === '-h') {
    printUsage()
    return 0
  }
  if (command === 'stop') return cmdStop()
  if (command === 'status') return cmdStatus()
  if (command === 'url') return cmdUrl()
  if (command === 'version') return cmdVersion()
  if (command === 'setup') return cmdSetup()
  if (command !== 'start') {
    printUsage()
    throw new Error(`unknown command: ${command}`)
  }

  requireCanonicalAgentID()
  const background = rest.includes('--background') || rest.includes('-d')
  const passthroughArgs = rest.filter(arg => arg !== '--background' && arg !== '-d')
  if (passthroughArgs.includes('--allow-mutations')) ensureWorkloadSlice()
  const binary = await resolveBinary()
  if (background) {
    if (systemctlUser('show-environment')) return startService(binary, passthroughArgs)
    console.error('no systemd user session: the agent runs as a process of this session and stops when this session ends')
    return startBackground(binary, passthroughArgs)
  }
  return startForeground(binary, passthroughArgs)
}

main().then(code => {
  if (typeof code === 'number') process.exitCode = code
}).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
