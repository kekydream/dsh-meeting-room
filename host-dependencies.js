/**
 * Install the plugin's own declared dependencies when a linked checkout lacks them.
 *
 * A plugin installed from npm gets its dependencies installed with it. One linked into the
 * profile as a directory does not: DSH installs nothing for a linked directory, so the
 * components this package declares (`onnxruntime-node` for handwriting, `pinyin-pro` for
 * term correction) are simply absent until someone runs the package manager in the plugin's
 * own directory. The handwriting pad explains that; this module lets a button do it.
 *
 * 本插件由博尔塔拉融媒体中心媒体传播与认知重点实验室制作。
 * 制作人：杨道泉　邮箱：yangdaoquan@qq.com
 * Copyright (c) 博尔塔拉融媒体中心媒体传播与认知重点实验室
 */
import { spawn } from 'node:child_process'

import { PACKAGE_DIR } from './host-constants.js'

/** How long one installation may run before it is stopped. */
export const DEPENDENCY_INSTALL_TIMEOUT_MS = 20 * 60 * 1000

/** Output lines kept for the panel, most recent last. */
const MAX_LINES = 40

/**
 * The one installation this process runs, as the panel reads it. There is nothing to gain
 * from two at once, and a second request while one runs simply reports the running one.
 */
export const dependencyInstall = {
  running: false,
  startedAt: 0,
  finishedAt: 0,
  ok: false,
  error: '',
  lines: [],
  exitCode: null,
  /** Where the current or last installation ran. */
  directory: '',
}

/** Timer that stops an installation which has run for too long; null while none runs. */
let stopTimer = null

/**
 * Where installations run: the plugin's own directory, unless a test points one elsewhere.
 * The route never takes a directory from its caller, so a request cannot aim it somewhere else.
 */
let installDirectory = PACKAGE_DIR

/**
 * Point the installation at another directory. For the smoke suite and the capture harness,
 * which must never run a real package manager against the real plugin directory.
 * @param directory - The directory to install in.
 */
export function setDependencyInstallDirectory(directory) {
  installDirectory = directory
}

/**
 * A copy of the installation's state, safe to send to the panel.
 * @returns the state with its own list of output lines.
 */
export function dependencyInstallState() {
  return {
    running: dependencyInstall.running,
    startedAt: dependencyInstall.startedAt,
    finishedAt: dependencyInstall.finishedAt,
    ok: dependencyInstall.ok,
    error: dependencyInstall.error,
    lines: [...dependencyInstall.lines],
    exitCode: dependencyInstall.exitCode,
  }
}

/**
 * How to reach a package manager.
 *
 * The Desktop launcher hands the Host its bundled pnpm through the profile facts
 * (`command` is the runtime's own executable and `args` lead to the bundled `pnpm.mjs`,
 * with the environment that executable needs). A profile launched another way may carry
 * nothing, in which case a `pnpm` on PATH is the only remaining option.
 * @param ctx - Host context, for the optional profile facts.
 * @returns `{ command, args, env }`.
 */
export function packageManagerInvocation(ctx) {
  const provided = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.packageManager : undefined
  if (provided !== null && provided !== undefined && typeof provided.command === 'string' && Array.isArray(provided.args)) {
    return { command: provided.command, args: provided.args, env: provided.env ?? {} }
  }
  return { command: 'pnpm', args: [], env: {} }
}

/**
 * Record the end of an installation exactly once: a failed spawn reports both an error and
 * a close, and the two must not overwrite each other's verdict.
 * @param ctx - Host context, used to log the outcome.
 * @param ok - Whether the package manager exited with code 0.
 * @param error - Why it did not, in words for the panel; empty on success.
 * @param code - The exit code, when there was one.
 */
function finish(ctx, ok, error, code) {
  if (!dependencyInstall.running) return
  if (stopTimer !== null) clearTimeout(stopTimer)
  stopTimer = null
  dependencyInstall.running = false
  dependencyInstall.finishedAt = Date.now()
  dependencyInstall.ok = ok
  dependencyInstall.error = error
  dependencyInstall.exitCode = code
  if (ok) ctx?.logger?.info('meeting-room: installed the plugin dependencies in %s', dependencyInstall.directory)
  else ctx?.logger?.warn('meeting-room: could not install the plugin dependencies: %s', error)
}

/**
 * Run the package manager's install in the plugin's own directory, once at a time.
 *
 * Nothing about the command is chosen by the caller: it is always the launcher's pnpm (or
 * `pnpm` on PATH), always `install`, always in this plugin's directory, and never with the
 * packages' own install scripts — those are not needed for the two components on the
 * platforms this plugin supports, and not running them keeps the button's blast radius to
 * "the two packages this plugin declares". The output is kept for the panel to show.
 * @param ctx - Host context, for the launcher's package manager and logging.
 * @param directory - Where to install; the plugin's own directory unless a test said otherwise.
 * @returns the state right after the installation started.
 */
export function startDependencyInstall(ctx, directory = installDirectory) {
  if (dependencyInstall.running) return dependencyInstallState()
  const invocation = packageManagerInvocation(ctx)
  Object.assign(dependencyInstall, { running: true, startedAt: Date.now(), finishedAt: 0, ok: false, error: '', lines: [], exitCode: null })
  dependencyInstall.directory = directory
  // A profile carries no npm configuration of its own into this: the launcher's
  // environment is the one DSH itself uses for package operations.
  const env = { ...process.env, ...invocation.env }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith('npm_config_')) delete env[key]
  }
  let child
  try {
    child = spawn(invocation.command, [
      ...invocation.args,
      'install',
      '--ignore-scripts',
      '--reporter=append-only',
      '--config.confirm-modules-purge=false',
      // Only the packages this plugin declares. Without this, pnpm would also add the
      // optional `sherpa-onnx-node` peer, which the speaker worker already reads from the
      // DSH installation; installing a second copy would add 20 MB and change nothing.
      '--config.auto-install-peers=false',
    ], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (error) {
    finish(ctx, false, `无法启动安装程序：${error instanceof Error ? error.message : String(error)}`, null)
    return dependencyInstallState()
  }
  let pending = ''
  const take = (text) => {
    pending += text
    const cut = pending.lastIndexOf('\n')
    if (cut === -1) return
    for (const line of pending.slice(0, cut).split('\n')) {
      const trimmed = line.replace(/\r/g, '').trim()
      if (trimmed === '') continue
      dependencyInstall.lines.push(trimmed)
      if (dependencyInstall.lines.length > MAX_LINES) dependencyInstall.lines.shift()
    }
    pending = pending.slice(cut + 1)
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  let timedOut = false
  stopTimer = setTimeout(() => {
    timedOut = true
    child.kill()
  }, DEPENDENCY_INSTALL_TIMEOUT_MS)
  child.on('error', (error) => {
    const notFound = error?.code === 'ENOENT'
    finish(ctx, false, notFound
      ? '没有找到可用的 pnpm，无法自动安装。请按说明手动安装。'
      : `无法启动安装程序：${error instanceof Error ? error.message : String(error)}`, null)
  })
  child.on('close', (code) => {
    take('\n')
    if (timedOut) {
      finish(ctx, false, `安装超过 ${Math.round(DEPENDENCY_INSTALL_TIMEOUT_MS / 60000)} 分钟仍未结束，已停止。请检查网络后重试，或按说明手动安装。`, code)
    } else if (code === 0) {
      finish(ctx, true, '', code)
    } else {
      finish(ctx, false, `安装没有完成（退出码 ${code}）。可能是网络问题：请稍后重试，或按说明手动安装。`, code)
    }
  })
  return dependencyInstallState()
}
