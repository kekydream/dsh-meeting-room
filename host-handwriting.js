/**
 * Handwriting recognition support for the meeting-room plugin.
 *
 * Extracted from index.js to keep the host entry focused on routing and meeting state.
 * This module owns the pinned DAMO model metadata, asset download/verification, ONNX
 * runtime resolution, and the child-process worker that performs recognition.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm, stat, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'

import { PACKAGE_DIR } from './host-constants.js'
import { activeModel, verifyModel, modelDirectory } from './host-models.js'

/** Pinned handwriting recognizer assets: the ModelScope DAMO line model and its vocabulary. */
export const HANDWRITING_ASSETS = [
  {
    name: 'handwriting-damo.onnx',
    bytes: 76859029,
    sha256: 'a98dddb2b4ee1bd0b358bd087ecebc242767eae6657682569fb5e87ce96ea82e',
    path: 'iic/cv_convnextTiny_ocr-recognition-handwritten_damo/repo?Revision=master&FilePath=model.onnx',
  },
  {
    name: 'vocab.txt',
    bytes: 30333,
    path: 'iic/cv_convnextTiny_ocr-recognition-handwritten_damo/repo?Revision=master&FilePath=vocab.txt',
  },
]

/** ModelScope answers directly from the mainland, unlike the GitHub release assets. */
export const HANDWRITING_ORIGINS = [
  'https://www.modelscope.cn/api/v1/models/',
]

/**
 * Resolve the directory holding handwriting assets.
 * @returns an absolute directory path.
 */
export function handwritingDirectory() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'handwriting')
}

/**
 * Handwriting support as this process sees it. `missing`, `fix` and `directory` are filled
 * when a component the plugin declares is not installed (a linked checkout); they let the
 * panel explain the situation instead of failing on the first recognition.
 */
export const handwritingState = { phase: 'unprepared', message: '', modulePath: '', modelId: '', modelPath: '', missing: '', fix: '', directory: '' }

/**
 * The handwriting model this installation runs: the registry's active choice when it is present
 * and verified, otherwise the pinned one. Same rule as the speaker model, same reason — the
 * registry is data, so a better model can be installed without touching code.
 * @returns `{ id, directory, file, path }` or null when the registry has nothing usable.
 */
export async function handwritingModelInUse() {
  const chosen = await activeModel('handwriting').catch(() => undefined)
  if (chosen === undefined || chosen.runtime !== 'onnx' || (chosen.files ?? []).length === 0) return null
  const state = await verifyModel(chosen).catch(() => null)
  if (state === null || state.verified !== true) return null
  const file = chosen.files[0]
  return {
    id: chosen.id,
    directory: modelDirectory(chosen),
    file: file.name,
    path: join(modelDirectory(chosen), file.name),
  }
}

/** The running handwriting worker, or null. */
let handwritingWorker = null

/** Longest one origin of a handwriting asset may take, connect and body together. */
const HANDWRITING_DOWNLOAD_TIMEOUT_MS = 300_000

/**
 * Download any missing handwriting asset, verifying its byte count and digest.
 * @param ctx - Host context, used for logging which origin failed.
 * @returns after every asset is present.
 */
export async function ensureHandwritingAssets(ctx) {
  const directory = handwritingDirectory()
  await mkdir(directory, { recursive: true })
  for (const asset of HANDWRITING_ASSETS) {
    const target = join(directory, asset.name)
    try {
      const info = await stat(target)
      if (info.size === asset.bytes) continue
    } catch {
      // Absent: fall through to the download.
    }
    let lastError = 'no origin answered'
    for (const origin of HANDWRITING_ORIGINS) {
      const part = `${target}.${process.pid}.part`
      try {
        // The same deadline as the speaker model: an origin that never answers must not
        // hold the request open forever, and the signal aborts a stalled body as well.
        const response = await fetch(`${origin}${asset.path}`, { signal: AbortSignal.timeout(HANDWRITING_DOWNLOAD_TIMEOUT_MS) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const chunks = []
        const hash = createHash('sha256')
        let size = 0
        for await (const chunk of response.body) {
          size += chunk.length
          if (size > asset.bytes) throw new Error('response exceeds the pinned size')
          hash.update(chunk)
          chunks.push(chunk)
        }
        if (size !== asset.bytes) throw new Error(`size ${size} differs from the pinned ${asset.bytes}`)
        if (asset.sha256 !== undefined && hash.digest('hex') !== asset.sha256) throw new Error('sha256 differs from the pinned digest')
        await writeFile(part, Buffer.concat(chunks))
        await rename(part, target)
        break
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        ctx.logger.warn('meeting-room: handwriting asset failed (%s): %s', origin, lastError)
        await rm(part, { force: true })
      }
    }
    try {
      await stat(target)
    } catch {
      throw new Error(`handwriting asset ${asset.name} could not be downloaded: ${lastError}`)
    }
  }
}

/**
 * The first place the runtime is looked up: beside this plugin, which is where an installed
 * copy of it lives. The capture harness and the smoke suite replace it to reproduce a
 * checkout that has nothing installed, even on a machine where it has.
 */
let runtimeBesidePlugin = () => createRequire(import.meta.url).resolve('onnxruntime-node')

/**
 * Replace the lookup beside the plugin. For tests only.
 * @param lookup - The lookup to use, or null to restore the real one.
 */
export function setRuntimeBesidePluginLookup(lookup) {
  runtimeBesidePlugin = lookup ?? (() => createRequire(import.meta.url).resolve('onnxruntime-node'))
}

/**
 * Resolve the ONNX runtime entry.
 *
 * A `peerDependencies` declaration only routes a bare specifier to an entry that exists in
 * the dsh *installation* — that is how `sherpa-onnx-node` resolves, because a shipped
 * provider depends on it. A package installed into the *profile* has no such entry, so the
 * resolver falls through to plain Node lookup and fails. Resolve from the profile directory
 * in that case; the launcher-provided context supplies the path.
 * @param ctx - Host context.
 * @returns the absolute module path to load in the worker.
 * @throws a `missing-dependency` error, in words a person can act on, when neither location
 *   holds the runtime.
 */
export function resolveOnnxRuntime(ctx) {
  const errors = []
  try {
    return runtimeBesidePlugin()
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }
  // Optional service: present only in a profile launched by dsh, so read it with ctx.get.
  const profileDir = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.dir : undefined
  if (typeof profileDir === 'string' && profileDir !== '') {
    try {
      return createRequire(join(profileDir, 'package.json')).resolve('onnxruntime-node')
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  // "Cannot find module 'onnxruntime-node'" names a resolver, not a problem a person can
  // act on. The real situation: this plugin was linked into the profile as a directory, and
  // DSH does not install a linked directory's dependencies. Say that, and what to run.
  const error = new Error(
    '手写识别需要的组件（onnxruntime-node）没有安装：手写笔记暂时只能保存为图片，不能识别成文字。'
    + `最常见的原因是插件以目录链接的方式安装，DSH 不会替这种安装方式安装依赖。`
    + `修复方法：在插件目录（${PACKAGE_DIR}）执行 ${DEPENDENCY_FIX}，然后重启 Harness；`
    + '或者从「插件」页重新安装一次本插件。',
  )
  error.code = 'missing-dependency'
  error.missing = 'onnxruntime-node'
  error.detail = errors.join('; ')
  throw error
}

/** The command that installs what a linked checkout lacks. */
export const DEPENDENCY_FIX = 'pnpm install'

/**
 * Find out before the first stroke whether handwriting can run at all.
 *
 * Resolving the runtime costs nothing (no download, no worker), so the pad can ask as it
 * opens. Until this existed the first sign of trouble was an English resolver error after
 * the person had already written something and pressed "recognize".
 * @param ctx - Host context, for the profile directory.
 * @returns `{ missing, message, fix, directory }` when a component is missing, else null.
 */
export function handwritingDependencyProblem(ctx) {
  if (handwritingWorker !== null) return null
  // The path recorded earlier can stop existing: the components were removed under a running
  // host (the pad was open, then the install was undone to try the button). Look again then.
  if (handwritingState.modulePath !== '' && existsSync(handwritingState.modulePath)) return null
  handwritingState.modulePath = ''
  try {
    handwritingState.modulePath = resolveOnnxRuntime(ctx)
    // The component arrived since the last answer (the pad's install button, or a manual
    // install): the earlier "missing" verdict must not keep the pad saying it is unavailable.
    if (handwritingState.missing !== '') {
      handwritingState.missing = ''
      handwritingState.fix = ''
      handwritingState.directory = ''
      handwritingState.message = ''
      if (handwritingState.phase === 'failed') handwritingState.phase = 'unprepared'
    }
    return null
  } catch (error) {
    if (error?.code !== 'missing-dependency') throw error
    if (handwritingState.missing !== error.missing) {
      ctx?.logger?.warn('meeting-room: handwriting runtime is missing: %s', error.detail)
    }
    handwritingState.phase = 'failed'
    handwritingState.message = error.message
    handwritingState.missing = error.missing
    handwritingState.fix = DEPENDENCY_FIX
    handwritingState.directory = PACKAGE_DIR
    return { missing: error.missing, message: error.message, fix: DEPENDENCY_FIX, directory: PACKAGE_DIR }
  }
}

/**
 * Start the handwriting worker when it is not running. The model loads once per process, so
 * every later recognition is tens of milliseconds.
 * @param ctx - Host context.
 * @returns the running worker.
 */
export function ensureHandwritingWorker(ctx) {
  if (handwritingWorker !== null) return handwritingWorker
  // Resolve again when nothing was recorded, or when what was recorded has been removed.
  if (handwritingState.modulePath === '' || !existsSync(handwritingState.modulePath)) {
    handwritingState.modulePath = resolveOnnxRuntime(ctx)
  }
  const directory = handwritingDirectory()
  const child = spawn(process.execPath, [
    join(PACKAGE_DIR, 'handwriting-worker.js'),
    handwritingState.modulePath,
    // Whatever prepareHandwriting settled on; the pinned path remains the fallback.
    handwritingState.modelPath === '' ? join(directory, 'handwriting-damo.onnx') : handwritingState.modelPath,
    // The vocabulary always travels with the pinned assets; a chosen model keeps its own copy
    // in its own directory when it has one.
    handwritingState.modelPath === '' ? join(directory, 'vocab.txt') : join(handwritingState.modelPath, '..', 'vocab.txt'),
  ], { stdio: ['pipe', 'pipe', 'pipe'] })
  const worker = { child, ready: false, pending: new Map(), nextId: 1, buffer: '' }
  handwritingWorker = worker

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (text) => {
    worker.buffer += text
    let index = worker.buffer.indexOf('\n')
    while (index !== -1) {
      const line = worker.buffer.slice(0, index).trim()
      worker.buffer = worker.buffer.slice(index + 1)
      if (line !== '') {
        try {
          const message = JSON.parse(line)
          if (message.ready === true) {
            worker.ready = true
            handwritingState.phase = 'ready'
            handwritingState.message = ''
            ctx.logger.info('meeting-room: handwriting worker ready (%s tokens)', message.vocab)
          } else if (typeof message.fatal === 'string') {
            handwritingState.phase = 'failed'
            handwritingState.message = message.fatal
            ctx.logger.warn('meeting-room: handwriting worker failed: %s', message.fatal)
          } else if (typeof message.id === 'string') {
            const settle = worker.pending.get(message.id)
            worker.pending.delete(message.id)
            if (settle !== undefined) settle(message)
          }
        } catch {
          ctx.logger.warn('meeting-room: unreadable handwriting worker line')
        }
      }
      index = worker.buffer.indexOf('\n')
    }
  })
  const stop = (reason) => {
    for (const settle of worker.pending.values()) settle({ error: reason })
    worker.pending.clear()
    worker.ready = false
    if (handwritingWorker === worker) handwritingWorker = null
    if (handwritingState.phase === 'ready') {
      handwritingState.phase = 'failed'
      handwritingState.message = reason
    }
  }
  child.on('exit', (code) => stop(`handwriting worker exited (${code ?? 'signal'})`))
  child.on('error', (error) => stop(`handwriting worker could not start: ${error.message}`))
  return worker
}

/**
 * Prepare handwriting support: verified assets, then a ready worker.
 * @param ctx - Host context.
 * @returns after preparation settles; state carries any failure reason.
 */
export async function prepareHandwriting(ctx) {
  if (handwritingState.phase === 'ready') return
  handwritingState.phase = 'downloading'
  handwritingState.message = ''
  try {
    // A verified model chosen in the registry is used as it is; otherwise the pinned assets are
    // fetched exactly as before.
    const inUse = await handwritingModelInUse()
    if (inUse !== null) {
      handwritingState.modelId = inUse.id
      handwritingState.modelPath = inUse.path
    } else {
      handwritingState.modelId = 'handwriting.damo.line'
      await ensureHandwritingAssets(ctx)
      handwritingState.modelPath = join(handwritingDirectory(), 'handwriting-damo.onnx')
    }
    const worker = ensureHandwritingWorker(ctx)
    const deadline = Date.now() + 120_000
    while (!worker.ready && handwritingState.phase !== 'failed' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (!worker.ready && handwritingState.phase !== 'failed') {
      handwritingState.phase = 'failed'
      handwritingState.message = 'handwriting worker did not become ready in time'
    }
  } catch (error) {
    handwritingState.phase = 'failed'
    handwritingState.message = error instanceof Error ? error.message : String(error)
    // A missing component is reported with its fix, so the setup notice can say what to run.
    handwritingState.missing = typeof error?.missing === 'string' ? error.missing : ''
    handwritingState.fix = typeof error?.missing === 'string' ? DEPENDENCY_FIX : ''
    handwritingState.directory = typeof error?.missing === 'string' ? PACKAGE_DIR : ''
  }
}

/**
 * Recognize one packed drawing.
 * @param ctx - Host context.
 * @param payload - `{ chunks, pixelsBase64 }`.
 * @returns the recognized text, or an empty string.
 */
export async function recognizeHandwriting(ctx, payload) {
  if (handwritingState.phase !== 'ready') {
    await prepareHandwriting(ctx)
    if (handwritingState.phase !== 'ready') {
      throw new Error(handwritingState.message === '' ? 'handwriting support is unavailable' : handwritingState.message)
    }
  }
  const worker = ensureHandwritingWorker(ctx)
  const id = String(worker.nextId)
  worker.nextId += 1
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.pending.delete(id)
      reject(new Error('handwriting recognition timed out'))
    }, 60_000)
    worker.pending.set(id, (message) => {
      clearTimeout(timer)
      if (typeof message.error === 'string') reject(new Error(message.error))
      else resolve(typeof message.text === 'string' ? message.text : '')
    })
    worker.child.stdin.write(`${JSON.stringify({
      id,
      chunks: payload.chunks,
      pixelsBase64: payload.pixelsBase64,
    })}\n`)
  })
}

/**
 * Stop the handwriting worker at disposal.
 * @returns after the child process is signalled.
 */
export function disposeHandwriting() {
  const worker = handwritingWorker
  handwritingWorker = null
  if (worker !== null) {
    try {
      worker.child.stdin.end()
      worker.child.kill()
    } catch {
      // The child is already gone; nothing to release.
    }
  }
}
