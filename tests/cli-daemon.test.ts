import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli, type DaemonState } from '../src/bin.ts'

class StringBufferOutput {
  public value = ''
  write(chunk: string): boolean {
    this.value += chunk
    return true
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(err => (err ? reject(err) : resolvePort(port)))
    })
    srv.on('error', reject)
  })
}

function createMockBinaries(sandboxDir: string): { dshBin: string; npmBin: string; fakePkgRoot: string } {
  const binDir = join(sandboxDir, 'bin')
  const fakePkgRoot = join(sandboxDir, 'pkg')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(fakePkgRoot, { recursive: true })
  writeFileSync(join(fakePkgRoot, 'cordis.patch.yml'), '# test patch\n', 'utf8')

  const dshBin = join(binDir, 'fake-dsh')
  writeFileSync(
    dshBin,
    `#!/usr/bin/env node
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const args = process.argv.slice(2)
if (process.env.MOCK_DSH_CALLS) fs.appendFileSync(process.env.MOCK_DSH_CALLS, JSON.stringify(args) + '\\n')
if (args.includes('--version')) {
  process.stdout.write((process.env.MOCK_DSH_VERSION || '0.3.0-rc.2') + '\\n')
  process.exit(0)
}
if (args.includes('--dump-default-config')) {
  const idx = args.indexOf('--profile')
  const profile = idx >= 0 ? args[idx + 1] : 'qoder-web'
  const dshHome = process.env.DSH_HOME
  const dir = path.join(dshHome, 'profiles', profile)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: {} }), 'utf8')
  process.exit(0)
}
if (args[0] === 'plugin') {
  const idx = args.indexOf('--profile')
  const profile = idx >= 0 ? args[idx + 1] : 'qoder-web'
  const dir = path.join(process.env.DSH_HOME, 'profiles', profile)
  fs.mkdirSync(dir, { recursive: true })
  const pkgFile = path.join(dir, 'package.json')
  if (args.includes('add')) {
    fs.writeFileSync(pkgFile, JSON.stringify({ dependencies: { '@qoder-ai/dsh-agent-qoder-cloud-agents': 'file:plugin.tgz' } }), 'utf8')
  }
  process.exit(0)
}

if (process.env.MOCK_DSH_CALLS) process.exit(0)
const portIdx = args.indexOf('--port')
const hostIdx = args.indexOf('--host')
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3080
const host = hostIdx >= 0 ? args[hostIdx + 1] : '127.0.0.1'
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, pid: process.pid }))
})
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
})
server.listen(port, host)
`,
    'utf8',
  )
  chmodSync(dshBin, 0o755)

  const npmBin = join(binDir, 'fake-npm')
  writeFileSync(
    npmBin,
    `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args[0] === 'pack') {
  const name = 'qoder-ai-dsh-agent-qoder-cloud-agents-0.2.1.tgz'
  fs.writeFileSync(path.join(process.cwd(), name), 'fake-tarball', 'utf8')
  process.stdout.write(name + '\\n')
  process.exit(0)
}
process.exit(0)
`,
    'utf8',
  )
  chmodSync(npmBin, 0o755)

  return { dshBin, npmBin, fakePkgRoot }
}

describe('qoder-harness CLI daemon lifecycle', () => {
  const tempDirs: string[] = []
  const spawnedPids: number[] = []

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    for (const pid of spawnedPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already terminated
      }
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces --require-pat in doctor without leaking token values', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-doctor-'))
    tempDirs.push(sandbox)
    const dshHome = join(sandbox, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const { dshBin, npmBin, fakePkgRoot } = createMockBinaries(sandbox)

    const outMissing = new StringBufferOutput()
    const errMissing = new StringBufferOutput()
    const missingCode = await runCli(['doctor', '--require-pat'], {
      env: { ...process.env, DSH_HOME: dshHome, QODER_CLOUD_AGENTS_PAT: '', QODER_PERSONAL_ACCESS_TOKEN: '' },
      packageRoot: fakePkgRoot,
      dshBin,
      npmBin,
      stdout: outMissing,
      stderr: errMissing,
    })
    expect(missingCode).toBe(2)
    expect(errMissing.value).toContain('QODER_CLOUD_AGENTS_PAT')

    const secretToken = 'pt-super-secret-do-not-print-999'
    writeFileSync(join(dshHome, '.env'), `QODER_CLOUD_AGENTS_PAT=${secretToken}\n`, 'utf8')

    const outOk = new StringBufferOutput()
    const errOk = new StringBufferOutput()
    const okCode = await runCli(['doctor', '--require-pat'], {
      env: { ...process.env, DSH_HOME: dshHome, QODER_CLOUD_AGENTS_PAT: '', QODER_PERSONAL_ACCESS_TOKEN: '' },
      packageRoot: fakePkgRoot,
      dshBin,
      npmBin,
      stdout: outOk,
      stderr: errOk,
    })
    expect(okCode).toBe(0)
    expect(outOk.value).toContain('Personal Access Token detected')
    expect(outOk.value).not.toContain(secretToken)
    expect(errOk.value).not.toContain(secretToken)
  })

  it('uses the manifest range for the CLI and every host peer', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) expect(range, name).toBe(pkg.engines.dsh)
    }
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-versions-'))
    tempDirs.push(sandbox)
    const { dshBin } = createMockBinaries(sandbox)
    for (const [version, supported] of [
      ['0.3.0-rc.1', true],
      ['0.3.0-rc.2', true],
      ['0.3.0-rc.3', true],
      ['0.3.0-rc.4', true],
      ['0.4.0-rc.1', true],
      ['0.4.0-rc.2', true],
      ['0.4.0', true],
      ['0.4.1', true],
      ['0.3.0-alpha.1', false],
      ['0.3.0-rc.5', false],
      ['0.3.0', false],
      ['0.3.1', false],
      ['0.4.0-alpha.1', false],
      ['0.5.0-rc.1', false],
      ['0.5.0', false],
      ['invalid', false],
    ] as const) {
      const stdout = new StringBufferOutput()
      const stderr = new StringBufferOutput()
      const code = await runCli(['doctor'], {
        dshBin, stdout, stderr,
        env: { ...process.env, DSH_HOME: sandbox, MOCK_DSH_VERSION: version },
      })
      expect(code, version).toBe(supported ? 0 : 1)
      if (supported) expect(stdout.value).toContain(`dsh CLI version: ${version}`)
      else expect(stderr.value).toContain(pkg.engines.dsh)
    }
  })

  it.each([
    { command: 'install', argv: ['install'], existing: false },
    { command: 'up', argv: ['up'], existing: false },
    { command: 'web with a new profile', argv: ['web'], existing: false },
    { command: 'web with an existing profile', argv: ['web'], existing: true },
    { command: 'default launch', argv: [], existing: true },
  ])('rejects an incompatible host before $command', async ({ argv, existing }) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-incompatible-'))
    tempDirs.push(sandbox)
    const home = join(sandbox, 'dsh-home')
    if (existing) mkdirSync(join(home, 'profiles', 'qoder-web'), { recursive: true })
    const { dshBin, npmBin, fakePkgRoot } = createMockBinaries(sandbox)
    const stderr = new StringBufferOutput()
    const calls = join(sandbox, 'calls.jsonl')
    expect(await runCli(argv, {
      dshBin, npmBin, packageRoot: fakePkgRoot, stderr, stdout: new StringBufferOutput(),
      env: { ...process.env, DSH_HOME: home, MOCK_DSH_CALLS: calls, MOCK_DSH_VERSION: '0.2.2-rc.5' },
    })).toBe(1)
    expect(stderr.value).toContain('>=0.3.0-rc.1 <=0.3.0-rc.4 || >=0.4.0-rc.1 <0.5.0-0')
    expect(stderr.value).toContain('found 0.2.2-rc.5')
    expect(readFileSync(calls, 'utf8').trim()).toBe('["--version"]')
    expect(existsSync(home)).toBe(existing)
  })

  it('refuses to start or report a successful stop on a foreign listener', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-isolation-'))
    tempDirs.push(sandbox)
    const home = join(sandbox, 'dsh-home')
    const { dshBin, npmBin, fakePkgRoot } = createMockBinaries(sandbox)
    const stderr = new StringBufferOutput()
    const opts = { dshBin, npmBin, packageRoot: fakePkgRoot, stderr, stdout: new StringBufferOutput() }
    const env = { ...process.env, DSH_HOME: home, QODER_CLOUD_AGENTS_PAT: 'test' }
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const bound = server.address()
      if (!bound || typeof bound === 'string') throw new Error('No TCP address')
      expect(await runCli(['up', '--port', String(bound.port)], { ...opts, env })).toBe(1)
      expect(stderr.value).toContain('unavailable')
      expect(existsSync(home)).toBe(false)
      const downError = new StringBufferOutput()
      expect(await runCli(['down', '--port', String(bound.port)], { ...opts, env, stderr: downError })).toBe(1)
      expect(downError.value).toContain(`Port ${bound.port}`)
      expect(opts.stdout.value).not.toContain('already stopped')
      expect(server.listening).toBe(true)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.skipIf(process.platform === 'win32').each([
    { state: 'missing', port: 3080 },
    { state: 'stale', port: 3180 },
  ])('reports a matching listener without killing it when the PID file is $state', async ({ state, port }) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-cli-orphan-'))
    tempDirs.push(home)
    if (state === 'stale') {
      mkdirSync(join(home, 'run'))
      writeFileSync(join(home, 'run/qoder-web.json'), JSON.stringify({
        profile: 'qoder-web', pid: 0, port, url: `http://127.0.0.1:${port}`,
      }))
    }
    // Simulate the OS view of the listener without touching the default port.
    writeFileSync(join(home, 'lsof'), `#!/bin/sh\n[ "$2" = "-iTCP:${port}" ] && echo 424242\n`, { mode: 0o755 })
    writeFileSync(join(home, 'ps'), '#!/bin/sh\necho "node /example/dsh --profile qoder-web"\n', { mode: 0o755 })
    vi.stubEnv('PATH', home + delimiter + process.env.PATH)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()))
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const opts = { env: { ...process.env, DSH_HOME: home }, stdout: new StringBufferOutput(), stderr: new StringBufferOutput() }
    expect(await runCli(['status'], opts)).toBe(0)
    expect(opts.stdout.value).toContain('Status:  running')
    expect(await runCli(['down'], opts)).toBe(1)
    expect(opts.stderr.value).toContain(`Port ${port}`)
    expect(opts.stderr.value).toContain('PID 424242')
    expect(opts.stdout.value).not.toContain('already stopped')
    expect(kill).not.toHaveBeenCalled()
  })

  it('supports idempotent up -> status -> restart up -> down lifecycle', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-up-'))
    tempDirs.push(sandbox)
    const dshHome = join(sandbox, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(dshHome, '.env'), 'QODER_CLOUD_AGENTS_PAT=pt-unit-test-token\n', 'utf8')
    const { dshBin, npmBin, fakePkgRoot } = createMockBinaries(sandbox)
    const port = await getFreePort()

    const baseOpts = {
      env: { ...process.env, DSH_HOME: dshHome, QODER_CLOUD_AGENTS_PAT: '', QODER_PERSONAL_ACCESS_TOKEN: '' },
      packageRoot: fakePkgRoot,
      dshBin,
      npmBin,
      readyTimeoutMs: 8_000,
    }

    // 1. Initial `up`
    const upOut1 = new StringBufferOutput()
    const upErr1 = new StringBufferOutput()
    const upCode1 = await runCli(['up', '--port', String(port), '--skip-build'], {
      ...baseOpts,
      stdout: upOut1,
      stderr: upErr1,
    })
    expect(upCode1).toBe(0)
    expect(upOut1.value).toContain(`http://127.0.0.1:${port}`)

    const statePath = join(dshHome, 'run', 'qoder-web.json')
    const state1 = JSON.parse(readFileSync(statePath, 'utf8')) as DaemonState
    spawnedPids.push(state1.pid)
    expect(state1.port).toBe(port)

    // 2. `status` reports running
    const statusOut1 = new StringBufferOutput()
    const statusCode1 = await runCli(['status', '--port', String(port)], {
      ...baseOpts,
      stdout: statusOut1,
      stderr: new StringBufferOutput(),
    })
    expect(statusCode1).toBe(0)
    expect(statusOut1.value).toContain('Status:  running')
    expect(statusOut1.value).toContain(String(state1.pid))

    // 3. Second `up` gracefully replaces previous PID on the same port
    const upOut2 = new StringBufferOutput()
    const upCode2 = await runCli(['up', '--port', String(port), '--skip-build'], {
      ...baseOpts,
      stdout: upOut2,
      stderr: new StringBufferOutput(),
    })
    expect(upCode2).toBe(0)
    const state2 = JSON.parse(readFileSync(statePath, 'utf8')) as DaemonState
    spawnedPids.push(state2.pid)
    expect(state2.pid).not.toBe(state1.pid)
    expect(() => process.kill(state1.pid, 0)).toThrow()

    // 4. `down` stops daemon and cleans up state file
    const downOut = new StringBufferOutput()
    const downCode = await runCli(['down', '--port', String(port)], {
      ...baseOpts,
      stdout: downOut,
      stderr: new StringBufferOutput(),
    })
    expect(downCode).toBe(0)
    expect(existsSync(statePath)).toBe(false)
    expect(() => process.kill(state2.pid, 0)).toThrow()

    // 5. `status` reports stopped (exit 1)
    const statusOut2 = new StringBufferOutput()
    const statusCode2 = await runCli(['status', '--port', String(port)], {
      ...baseOpts,
      stdout: statusOut2,
      stderr: new StringBufferOutput(),
    })
    expect(statusCode2).toBe(1)
    expect(statusOut2.value).toContain('Status:  stopped')
  })

  const lib = resolve(import.meta.dirname, '../lib')
  it.runIf(existsSync(join(lib, 'bin.js')))('runs the compiled CLI from a symlink without node_modules', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cli-symlink-'))
    tempDirs.push(sandbox)
    copyFileSync(resolve(lib, '../package.json'), join(sandbox, 'package.json'))
    mkdirSync(join(sandbox, 'lib'))
    for (const file of readdirSync(lib).filter(file => file.endsWith('.js'))) {
      copyFileSync(join(lib, file), join(sandbox, 'lib', file))
    }
    const linkPath = join(sandbox, 'qoder-harness')
    symlinkSync(join(sandbox, 'lib/bin.js'), linkPath)

    const res = spawnSync(process.execPath, ['--no-global-search-paths', linkPath, '--help'], { cwd: sandbox, encoding: 'utf8' })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('qoder-harness up')
  })
})
