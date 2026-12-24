#!/usr/bin/env node
/**
 * `qoder-harness` — local product launcher over an unmodified `@deepseek-ai/dsh` installation.
 *
 * Commands:
 * - `qoder-harness up [--port 3080] [--profile qoder-web] [--skip-build]`
 *     Idempotent build -> install -> restart background daemon -> HTTP readiness check.
 * - `qoder-harness status [--profile qoder-web] [--port 3080]`
 *     Inspect background daemon PID, HTTP reachability, PAT presence, and log path.
 * - `qoder-harness down [--profile qoder-web] [--port 3080]`
 *     Gracefully stop the background daemon for the profile.
 * - `qoder-harness web [dsh-web-flags...]`
 *     Boot isolated profile `qoder-web` in the foreground bound to 127.0.0.1.
 * - `qoder-harness install [--profile <name>]`
 *     Create/update an isolated dsh profile and install this bundle.
 * - `qoder-harness doctor [--require-pat]`
 *     Verify `dsh` binary, PAT presence, and bundle patch path.
 *
 * @module dsh-agent-qoder-cloud-agents/bin
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import satisfies from 'semver/functions/satisfies.js'
import { DEFAULT_BASE_URL, DEFAULT_PAT_ENV_KEYS } from './constants.ts'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PROFILE_NAME = 'qoder-web'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 3080
const DEFAULT_READY_TIMEOUT_MS = 25_000
const DSH_RANGE: string = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).engines.dsh

export interface DaemonState {
  readonly pid: number
  readonly profile: string
  readonly host: string
  readonly port: number
  readonly url: string
  readonly logPath: string
  readonly startedAt: string
}

export interface CliOutput {
  write(chunk: string): unknown
}

export interface CliRunOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly packageRoot?: string
  readonly dshBin?: string
  readonly npmBin?: string
  readonly stdout?: CliOutput
  readonly stderr?: CliOutput
  readonly readyTimeoutMs?: number
}

interface ResolvedCliContext {
  readonly env: NodeJS.ProcessEnv
  readonly packageRoot: string
  readonly patchPath: string
  readonly dshBin: string
  readonly npmBin: string
  readonly stdout: CliOutput
  readonly stderr: CliOutput
  readonly readyTimeoutMs: number
}

function resolveContext(options?: CliRunOptions): ResolvedCliContext {
  const packageRoot = options?.packageRoot ? resolve(options.packageRoot) : PACKAGE_ROOT
  return {
    env: options?.env ?? process.env,
    packageRoot,
    patchPath: join(packageRoot, 'cordis.patch.yml'),
    dshBin: options?.dshBin ?? 'dsh',
    npmBin: options?.npmBin ?? 'npm',
    stdout: options?.stdout ?? process.stdout,
    stderr: options?.stderr ?? process.stderr,
    readyTimeoutMs: options?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
  }
}

function resolveDshHomeDir(env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME && env.DSH_HOME.trim().length > 0
    ? resolve(env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
}

function resolveRunPaths(env: NodeJS.ProcessEnv, profile: string): {
  runDir: string
  statePath: string
  logPath: string
} {
  const runDir = join(resolveDshHomeDir(env), 'run')
  return {
    runDir,
    statePath: join(runDir, `${profile}.json`),
    logPath: join(runDir, `${profile}.log`),
  }
}

export function hasConfiguredPat(env: NodeJS.ProcessEnv = process.env): { found: boolean; source?: string } {
  for (const key of DEFAULT_PAT_ENV_KEYS) {
    if (env[key] && env[key]!.trim().length > 0) {
      return { found: true, source: `env:${key}` }
    }
  }
  const envFile = join(resolveDshHomeDir(env), '.env')
  if (existsSync(envFile)) {
    const content = readFileSync(envFile, 'utf8')
    for (const key of DEFAULT_PAT_ENV_KEYS) {
      const pattern = new RegExp(`^\\s*${key}\\s*=\\s*\\S+`, 'm')
      if (pattern.test(content)) {
        return { found: true, source: envFile }
      }
    }
  }
  return { found: false }
}

function runDsh(ctx: ResolvedCliContext, args: readonly string[], stdio: 'inherit' | 'pipe' = 'inherit') {
  const effectiveStdio = stdio === 'inherit' && (ctx.stdout !== process.stdout || ctx.stderr !== process.stderr)
    ? 'pipe'
    : stdio
  const res = spawnSync(ctx.dshBin, args, {
    stdio: effectiveStdio,
    env: ctx.env,
    encoding: 'utf8',
  })
  if (stdio === 'inherit' && effectiveStdio === 'pipe') {
    if (res.stdout) ctx.stdout.write(res.stdout)
    if (res.stderr) ctx.stderr.write(res.stderr)
  }
  return res
}

function printHelp(ctx: ResolvedCliContext): void {
  ctx.stdout.write(
    [
      'qoder-harness — Local Web (127.0.0.1) & Desktop harness powered by Qoder Cloud Agents',
      '',
      'Usage:',
      '  qoder-harness up [--port 3080] [--host 127.0.0.1] [--profile qoder-web] [--skip-build]',
      '  qoder-harness status [--profile qoder-web] [--port 3080]',
      '  qoder-harness down [--profile qoder-web] [--port 3080]',
      '  qoder-harness web [--port <port>] [--host 127.0.0.1] [extra dsh web flags...]',
      '  qoder-harness install [--profile <profile-name>]',
      '  qoder-harness doctor [--require-pat]',
      '',
      'Environment:',
      `  ${DEFAULT_PAT_ENV_KEYS[0]} / ${DEFAULT_PAT_ENV_KEYS[1]}   Qoder Personal Access Token (or set in ~/.dsh/.env)`,
      `  QODER_CLOUD_AGENTS_BASE_URL          Gateway URL (default: ${DEFAULT_BASE_URL})`,
      '',
    ].join('\n'),
  )
}

function compatibleHost(ctx: ResolvedCliContext): string | undefined {
  const versionCheck = runDsh(ctx, ['--version'], 'pipe')
  const version = versionCheck.status === 0 ? versionCheck.stdout.trim() : ''
  // Match the host's engines.dsh check, including prerelease versions.
  if (!satisfies(version, DSH_RANGE, { includePrerelease: true })) {
    const detail = version ? `found ${version}` : 'could not read the version from dsh --version'
    ctx.stderr.write(`✗ This bundle requires @deepseek-ai/dsh ${DSH_RANGE} in PATH (${detail}).\n`)
    return undefined
  }
  return version
}

function runDoctor(rawArgs: readonly string[], ctx: ResolvedCliContext): number {
  const requirePat = rawArgs.includes('--require-pat')
  const version = compatibleHost(ctx)
  if (!version) return 1
  ctx.stdout.write(`✓ dsh CLI version: ${version}\n`)
  ctx.stdout.write(`✓ Bundle patch path: ${ctx.patchPath}\n`)

  const pat = hasConfiguredPat(ctx.env)
  if (pat.found) {
    ctx.stdout.write(`✓ Qoder Personal Access Token detected (${pat.source})\n`)
    return 0
  }

  const envFile = join(resolveDshHomeDir(ctx.env), '.env')
  const msg = `! Qoder Personal Access Token not detected yet. Add ${DEFAULT_PAT_ENV_KEYS[0]}=pt-... to ${envFile}\n`
  if (requirePat) {
    ctx.stderr.write(msg)
    return 2
  }
  ctx.stdout.write(msg)
  return 0
}

function runInstall(rawArgs: readonly string[], ctx: ResolvedCliContext): number {
  let profile = DEFAULT_PROFILE_NAME
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (arg === '--profile' && rawArgs[i + 1]) {
      profile = rawArgs[++i]!
    } else if (arg?.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    }
  }

  const dshHome = resolveDshHomeDir(ctx.env)
  const profileDir = join(dshHome, 'profiles', profile)
  if (!existsSync(profileDir) && profile !== 'web') {
    ctx.stdout.write(`Initializing isolated profile "${profile}" from shipped "web" template...\n`)
    const initRes = runDsh(ctx, ['--profile', profile, '--from-default-profile', 'web', '--dump-default-config'], 'pipe')
    if (initRes.status !== 0) {
      ctx.stderr.write(initRes.stderr || 'Failed to initialize profile.\n')
      return initRes.status ?? 1
    }
  }

  ctx.stdout.write(`Packing and installing @qoder-ai/dsh-agent-qoder-cloud-agents into profile "${profile}"...\n`)
  const packRes = spawnSync(ctx.npmBin, ['pack', '--quiet'], {
    cwd: ctx.packageRoot,
    env: ctx.env,
    encoding: 'utf8',
  })
  if (packRes.status !== 0) {
    ctx.stderr.write(packRes.stderr || 'npm pack failed.\n')
    return packRes.status ?? 1
  }
  const tgzName = packRes.stdout.trim().split(/\r?\n/).pop()!
  const packedTgzPath = resolve(ctx.packageRoot, tgzName)
  const stableDir = join(dshHome, 'plugins')
  mkdirSync(stableDir, { recursive: true })
  const stableTgzPath = join(stableDir, 'dsh-agent-qoder-cloud-agents.tgz')
  copyFileSync(packedTgzPath, stableTgzPath)
  rmSync(packedTgzPath, { force: true })

  const profilePkgJson = join(profileDir, 'package.json')
  if (existsSync(profilePkgJson)) {
    const profilePkgText = readFileSync(profilePkgJson, 'utf8')
    for (const pkgName of ['@qoder-ai/dsh-agent-qoder-cloud-agents', 'dsh-agent-qoder-cloud-agents']) {
      if (profilePkgText.includes(`"${pkgName}"`)) {
        runDsh(ctx, ['plugin', '--profile', profile, 'remove', pkgName], 'pipe')
      }
    }
  }

  const addRes = runDsh(ctx, ['plugin', '--profile', profile, 'add', '--force', stableTgzPath], 'inherit')
  return addRes.status ?? 1
}

function runWeb(extraArgs: readonly string[], ctx: ResolvedCliContext): number {
  if (!compatibleHost(ctx)) return 1
  const profileDir = join(resolveDshHomeDir(ctx.env), 'profiles', DEFAULT_PROFILE_NAME)
  if (!existsSync(profileDir)) {
    const code = runInstall(['--profile', DEFAULT_PROFILE_NAME], ctx)
    if (code !== 0) return code
  }
  const hasHostFlag = extraArgs.some(arg => arg === '--host' || arg.startsWith('--host='))
  const webArgs = hasHostFlag ? [...extraArgs] : ['--host', DEFAULT_HOST, ...extraArgs]
  const res = runDsh(ctx, ['--profile', DEFAULT_PROFILE_NAME, ...webArgs], 'inherit')
  return res.status ?? 1
}

interface ParsedDaemonArgs {
  readonly profile: string
  readonly host: string
  readonly port: number
  readonly portExplicit: boolean
  readonly skipBuild: boolean
  readonly extraArgs: readonly string[]
}

function parseDaemonArgs(rawArgs: readonly string[]): ParsedDaemonArgs {
  let profile = DEFAULT_PROFILE_NAME
  let host = DEFAULT_HOST
  let port = DEFAULT_PORT
  let portExplicit = false
  let skipBuild = false
  const extraArgs: string[] = []

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!
    if (arg === '--profile' && rawArgs[i + 1]) {
      profile = rawArgs[++i]!
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (arg === '--host' && rawArgs[i + 1]) {
      host = rawArgs[++i]!
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length)
    } else if (arg === '--port' && rawArgs[i + 1]) {
      port = Number.parseInt(rawArgs[++i]!, 10)
      portExplicit = true
    } else if (arg.startsWith('--port=')) {
      port = Number.parseInt(arg.slice('--port='.length), 10)
      portExplicit = true
    } else if (arg === '--skip-build') {
      skipBuild = true
    } else {
      extraArgs.push(arg)
    }
  }

  return { profile, host, port, portExplicit, skipBuild, extraArgs }
}

function validPort(port: number, ctx: ResolvedCliContext): boolean {
  if (Number.isInteger(port) && port > 0 && port <= 65535) return true
  ctx.stderr.write(`✗ Invalid port "${port}". Specify an integer between 1 and 65535.\n`)
  return false
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function getProcessCommandLine(pid: number): string {
  const res = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8' })
    : spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  return res.status === 0 ? (res.stdout || '').trim() : ''
}

function matchesProfileProcess(pid: number, profile: string): boolean {
  const cmd = getProcessCommandLine(pid)
  if (!cmd) return false
  const argv = cmd.replaceAll('"', '').split(/\s+/)
  return argv.some((arg, i) => arg === `--profile=${profile}` || (arg === '--profile' && argv[i + 1] === profile))
    && argv.some(arg => /(?:^|[/\\-])dsh(?:[/\\]lib[/\\]bin\.js)?$/.test(arg))
}

function findListeningPidsOnPort(port: number): number[] {
  if (process.platform === 'win32') return []
  const res = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
  if (res.status !== 0 || !res.stdout) return []
  return res.stdout
    .split(/\r?\n/)
    .map(line => Number.parseInt(line.trim(), 10))
    .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function terminatePidGracefully(pid: number, timeoutMs = 5_000): Promise<void> {
  if (!isPidAlive(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await sleep(100)
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited
    }
  }
}

function readDaemonState(statePath: string): DaemonState | undefined {
  if (!existsSync(statePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<DaemonState>
    if (typeof parsed.pid === 'number' && typeof parsed.port === 'number' && typeof parsed.url === 'string') {
      return parsed as DaemonState
    }
  } catch {
    // Ignore malformed state file
  }
  return undefined
}

function readLogTail(logPath: string, maxLines = 25): string {
  if (!existsSync(logPath)) return ''
  const fd = openSync(logPath, 'r')
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, 16 * 1024))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    const lines = buf.toString('utf8').trimEnd().split(/\r?\n/)
    if (size > buf.length) lines.shift()
    return lines.slice(-maxLines).join('\n')
      .replace(/([?&#](?:token|login|ticket)=|Bearer\s+|\bpt-)\S+/gi, '[redacted]')
  } finally {
    closeSync(fd)
  }
}

async function isHttpReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(1_200),
    })
    await res.body?.cancel()
    return res.ok || res.status === 401 || res.status === 303
  } catch {
    return false
  }
}

/** A bind probe also detects listeners on systems without lsof. */
function portAvailable(host: string, port: number): Promise<boolean> {
  return new Promise(resolvePort => {
    const probe = createServer()
    probe.once('error', () => resolvePort(false))
    probe.listen(port, host, () => probe.close(() => resolvePort(true)))
  })
}

async function stopExistingProfileDaemon(
  ctx: ResolvedCliContext,
  profile: string,
  targetPort: number,
): Promise<{ stoppedPid?: number; conflictPid?: number }> {
  const { statePath } = resolveRunPaths(ctx.env, profile)
  const existing = readDaemonState(statePath)
  let stoppedPid: number | undefined
  if (existing?.profile === profile && isPidAlive(existing.pid) && matchesProfileProcess(existing.pid, profile)) {
    await terminatePidGracefully(existing.pid)
    stoppedPid = existing.pid
  }
  rmSync(statePath, { force: true })

  // A matching listener alone cannot establish ownership by this DSH_HOME.
  return { stoppedPid, conflictPid: findListeningPidsOnPort(targetPort)[0] }
}

async function runUp(rawArgs: readonly string[], ctx: ResolvedCliContext): Promise<number> {
  const parsed = parseDaemonArgs(rawArgs)
  if (!validPort(parsed.port, ctx)) return 1

  // 1. Pre-flight check (dsh binary + PAT presence)
  if (!compatibleHost(ctx)) return 1
  const pat = hasConfiguredPat(ctx.env)
  if (!pat.found) {
    const envFile = join(resolveDshHomeDir(ctx.env), '.env')
    ctx.stderr.write(
      `✗ Missing Qoder Cloud Agents Personal Access Token. Set ${DEFAULT_PAT_ENV_KEYS[0]}=pt-... in ${envFile} before starting.\n`,
    )
    return 2
  }

  // 2. Build local TypeScript sources automatically when running inside a source checkout
  const current = readDaemonState(resolveRunPaths(ctx.env, parsed.profile).statePath)
  const ownPort = current?.port === parsed.port && current.host === parsed.host
    && isPidAlive(current.pid) && matchesProfileProcess(current.pid, parsed.profile)
  if (!ownPort && !await portAvailable(parsed.host, parsed.port)) {
    ctx.stderr.write(`✗ Port ${parsed.port} is unavailable. Pass a free --port.\n`)
    return 1
  }
  if (!parsed.skipBuild && existsSync(join(ctx.packageRoot, 'tsconfig.json'))) {
    ctx.stdout.write('Building TypeScript sources (`npm run build`)...\n')
    const buildRes = spawnSync(ctx.npmBin, ['run', 'build'], {
      cwd: ctx.packageRoot,
      env: ctx.env,
      encoding: 'utf8',
    })
    if (buildRes.status !== 0) {
      if (buildRes.stdout) ctx.stdout.write(buildRes.stdout)
      if (buildRes.stderr) ctx.stderr.write(buildRes.stderr)
      return buildRes.status ?? 1
    }
  }

  // 3. Install freshly packed tarball into the isolated profile
  const installCode = runInstall(['--profile', parsed.profile], ctx)
  if (installCode !== 0) return installCode

  // 4. Stop any previous daemon for this profile and check port conflicts
  const stopResult = await stopExistingProfileDaemon(ctx, parsed.profile, parsed.port)
  if (stopResult.conflictPid !== undefined) {
    ctx.stderr.write(
      `✗ Port ${parsed.port} is already occupied by another process (PID ${stopResult.conflictPid}). Pass --port <port> or stop that process first.\n`,
    )
    return 1
  }
  if (stopResult.stoppedPid !== undefined) {
    ctx.stdout.write(`Stopped previous "${parsed.profile}" process (${stopResult.stoppedPid}).\n`)
  }

  // 5. Spawn background daemon and wait for HTTP readiness
  const { runDir, statePath, logPath } = resolveRunPaths(ctx.env, parsed.profile)
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  const logFd = openSync(logPath, 'a', 0o600)
  const connectHost = parsed.host === '0.0.0.0' ? '127.0.0.1' : parsed.host
  const url = `http://${connectHost}:${parsed.port}`

  let childPid: number | undefined
  try {
    const child = spawn(
      ctx.dshBin,
      ['--profile', parsed.profile, '--host', parsed.host, '--port', String(parsed.port), ...parsed.extraArgs],
      {
        env: ctx.env,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      },
    )
    childPid = child.pid
    child.unref()
  } finally {
    closeSync(logFd)
  }

  if (!childPid) {
    ctx.stderr.write('✗ Failed to spawn background dsh process.\n')
    return 1
  }

  const state: DaemonState = {
    pid: childPid,
    profile: parsed.profile,
    host: parsed.host,
    port: parsed.port,
    url,
    logPath,
    startedAt: new Date().toISOString(),
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')

  const deadline = Date.now() + ctx.readyTimeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(childPid)) {
      rmSync(statePath, { force: true })
      const tail = readLogTail(logPath)
      ctx.stderr.write(`✗ qoder-harness exited prematurely (PID ${childPid}). Recent log (${logPath}):\n${tail}\n`)
      return 1
    }
    if (await isHttpReachable(url)) {
      ctx.stdout.write(
        [
          '✓ qoder-harness is up and reachable',
          `  URL:     ${url}`,
          `  PID:     ${childPid}`,
          `  Profile: ${parsed.profile}`,
          `  Log:     ${logPath}`,
          '',
        ].join('\n'),
      )
      return 0
    }
    await sleep(200)
  }

  const tail = readLogTail(logPath)
  ctx.stderr.write(
    `✗ Timed out waiting for ${url} after ${ctx.readyTimeoutMs}ms (PID ${childPid}). Recent log (${logPath}):\n${tail}\n`,
  )
  return 1
}

function daemonTarget(parsed: ParsedDaemonArgs, ctx: ResolvedCliContext) {
  const { statePath, logPath } = resolveRunPaths(ctx.env, parsed.profile)
  const state = readDaemonState(statePath)
  const port = parsed.portExplicit ? parsed.port : (state?.port ?? DEFAULT_PORT)
  const host = state?.host ?? parsed.host
  return { state, port, host, logPath: state?.logPath ?? logPath }
}

async function runStatus(rawArgs: readonly string[], ctx: ResolvedCliContext): Promise<number> {
  const parsed = parseDaemonArgs(rawArgs)
  const { state, port, host, logPath } = daemonTarget(parsed, ctx)
  if (!validPort(port, ctx)) return 1
  const pat = hasConfiguredPat(ctx.env)
  let activePid: number | undefined
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host
  const url = `http://${connectHost}:${port}`

  if (state && isPidAlive(state.pid) && matchesProfileProcess(state.pid, parsed.profile)) {
    activePid = state.pid
  } else {
    const matchingListener = findListeningPidsOnPort(port).find(pid => matchesProfileProcess(pid, parsed.profile))
    if (matchingListener !== undefined) {
      activePid = matchingListener
    }
  }

  const reachable = activePid !== undefined ? await isHttpReachable(url) : false
  const running = activePid !== undefined && reachable

  ctx.stdout.write(
    [
      `Status:  ${running ? 'running' : activePid !== undefined ? 'starting/unreachable' : 'stopped'}`,
      `Profile: ${parsed.profile}`,
      `URL:     ${url}`,
      `PID:     ${activePid ?? '-'}`,
      `PAT:     ${pat.found ? `configured (${pat.source})` : 'missing'}`,
      `Log:     ${logPath}`,
      '',
    ].join('\n'),
  )
  return running ? 0 : 1
}

async function runDown(rawArgs: readonly string[], ctx: ResolvedCliContext): Promise<number> {
  const parsed = parseDaemonArgs(rawArgs)
  const { host, port } = daemonTarget(parsed, ctx)
  if (!validPort(port, ctx)) return 1
  const { stoppedPid, conflictPid } = await stopExistingProfileDaemon(ctx, parsed.profile, port)
  if (conflictPid !== undefined || !await portAvailable(host, port)) {
    const listener = conflictPid === undefined ? '' : ` (PID ${conflictPid})`
    ctx.stderr.write(`✗ Port ${port} is still unavailable${listener}. Verify the listener before stopping it manually.\n`)
    return 1
  }
  if (stoppedPid !== undefined) {
    ctx.stdout.write(`✓ Stopped "${parsed.profile}" daemon (PID ${stoppedPid}).\n`)
  } else {
    ctx.stdout.write(`✓ "${parsed.profile}" daemon is already stopped.\n`)
  }
  return 0
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  options?: CliRunOptions,
): Promise<number> {
  const ctx = resolveContext(options)
  const [subcommand, ...rest] = argv
  switch (subcommand) {
    case undefined:
    case 'web':
      return runWeb(rest, ctx)
    case 'up':
      return runUp(rest, ctx)
    case 'status':
      return runStatus(rest, ctx)
    case 'down':
      return runDown(rest, ctx)
    case 'install':
      if (!compatibleHost(ctx)) return 1
      return runInstall(rest, ctx)
    case 'doctor':
      return runDoctor(rest, ctx)
    case '-h':
    case '--help':
    case 'help':
      printHelp(ctx)
      return 0
    default:
      ctx.stderr.write(`Unknown command "${subcommand}". Run "qoder-harness --help" for usage.\n`)
      return 1
  }
}

function isInvokedDirectly(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isInvokedDirectly()) {
  runCli().then(
    code => {
      process.exitCode = code
    },
    err => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
