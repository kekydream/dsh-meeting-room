/**
 * 录音链路复现台：不需要浏览器和麦克风，把插件的两半真实代码接在一起跑一遍。
 *
 * 「一场会议停止以后，再用 skill 开始新的一场，始终没有新的录音出现」这类问题，只看路由或
 * 只看面板都查不出来：它们出在两半之间的状态（宿主的录音句柄、面板的采集、工具的回执）。
 * 这个工具在一个 Node 进程里：
 *   - 宿主半边：加载真实的路由处理器、工具与会话模块（临时的 DSH_HOME、替身的语音服务）；
 *   - 浏览器半边：把真实的 client.js 用 React 挂进 jsdom，替身 AudioContext / getUserMedia /
 *     AudioWorkletNode，fetch 直接转给宿主处理器。
 * 于是「skill 请求 → 面板轮询 → /start → 采音 → /chunk → 两次点击停止 → /stop → 再次请求」
 * 整条链路可以重复执行。页面刷新用「重新加载客户端模块并清掉旧页面的定时器」来模拟。
 *
 * 用法（在任意装有 jsdom、react、react-dom 的目录里运行，例如先 `npm i --no-save jsdom react react-dom`）：
 *   node <插件目录>/tools/capture-harness.mjs [插件目录] [场景,场景…]
 * 场景：happy（停一场再开一场、换对话再开一场）| micfail（麦克风被占用）| reload（录音中页面刷新）
 *       | switchaway（录音时切换到别的对话）　　默认全部。任一场景失败时退出码为 1。
 *
 * 本插件由博尔塔拉融媒体中心媒体传播与认知重点实验室制作。
 * 制作人：杨道泉　邮箱：yangdaoquan@qq.com
 * Copyright (c) 博尔塔拉融媒体中心媒体传播与认知重点实验室
 */
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [pluginDir = resolve(here, '..'), scenarioList = 'happy,micfail,reload,switchaway'] = process.argv.slice(2)
// The stand-ins are not dependencies of this package: they are resolved from wherever the
// command is run, so a scratch directory can hold them without touching the plugin.
const scratchRequire = createRequire(join(process.cwd(), 'package.json'))
const jsdom = scratchRequire('jsdom')

const home = join(process.env.TEMP ?? '.', `meeting-room-harness-${Date.now()}`)
process.env.DSH_HOME = home
await fs.mkdir(home, { recursive: true })

const rawSetTimeout = globalThis.setTimeout
const sleep = (ms) => new Promise((resolveWait) => rawSetTimeout(resolveWait, ms))
const stamp = () => new Date().toISOString().slice(11, 23)
const log = (label, value = '') => console.log(`${stamp()} ${label}${value === '' ? '' : ` ${typeof value === 'string' ? value : JSON.stringify(value)}`}`)
/** Every expectation that did not hold, as `scenario: label`; decides the exit code. */
const failures = []
const expect = (ok, label) => { if (!ok) failures.push(`${currentScenario}: ${label}`); return ok }
let currentScenario = ''

// ── 宿主半边 ────────────────────────────────────────────────────────────────
const load = (file) => import(pathToFileURL(join(pluginDir, file)).href)
const { meetings } = await load('host-constants.js')
const tools = await load('host-tools.js')
const sessions = await load('host-sessions.js')
const { createHandler } = await load('host-routes.js')
const { speakerState } = await load('host-speaker.js')
// 复现台里没有发言人模型：'failed' 让 labelCue() 走空路径，面板也不会触发下载。
speakerState.phase = 'failed'

let chunkCalls = 0
const fakeSpeech = {
  resolve: ({ audio }) => ({ audio }),
  transcribe: async () => { chunkCalls += 1; await sleep(20); return { text: `第${chunkCalls}句话。` } },
  snapshot: () => ({ providers: [{ id: 'fake', preparation: { phase: 'ready' } }], selection: { providerId: 'fake', language: 'zh' } }),
  prepare() {},
}
const hostCtx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) {
    if (name === 'speechToText') return fakeSpeech
    if (name === 'sessionController') return { prompt: async () => {} }
    return undefined
  },
}
const handler = createHandler(hostCtx)

const recordingFor = (sessionId) => [...meetings.values()].find((meeting) => meeting.sessionId === sessionId && meeting.audioHandle !== undefined)
const meetingsOf = (sessionId) => [...meetings.values()].filter((meeting) => meeting.sessionId === sessionId)
  .map((meeting) => ({ id: meeting.id.slice(8, 16), recording: meeting.audioHandle !== undefined, segments: meeting.segments.length }))

// ── 浏览器半边 ─────────────────────────────────────────────────────────────
const errors = []
const virtualConsole = new jsdom.VirtualConsole()
virtualConsole.on('error', (...parts) => errors.push(parts.map(String).join(' ').slice(0, 300)))
virtualConsole.on('jsdomError', (error) => errors.push(`jsdom: ${String(error?.message ?? error).slice(0, 300)}`))
const dom = new jsdom.JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true, virtualConsole })
const { window } = dom
const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
define('window', window)
define('document', window.document)
define('navigator', window.navigator)
define('localStorage', window.localStorage)
define('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
define('IS_REACT_ACT_ENVIRONMENT', false)

let micCalls = 0
/** 1-based numbers of the getUserMedia calls that fail, as a busy or missing microphone would. */
const micFailures = new Set()
const liveNodes = []
class FakeAudioContext {
  constructor() { this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; this.state = 'running' }
  async resume() { this.state = 'running' }
  async close() { this.state = 'closed' }
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
}
class FakeAudioWorkletNode {
  constructor(audio) { this.audio = audio; this.port = { onmessage: null }; liveNodes.push(this) }
  connect() {}
  disconnect() {}
  push(block) { if (this.port.onmessage !== null) this.port.onmessage({ data: block }) }
}
define('AudioContext', FakeAudioContext)
define('AudioWorkletNode', FakeAudioWorkletNode)
URL.createObjectURL = () => 'blob:fake'
URL.revokeObjectURL = () => {}
Object.defineProperty(window.navigator, 'mediaDevices', {
  configurable: true,
  value: {
    getUserMedia: async () => {
      micCalls += 1
      if (micFailures.has(micCalls)) throw Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' })
      return { getTracks: () => [{ stop() {} }] }
    },
  },
})

/** `fetch` as the browser would issue it, answered by the real host handler. */
async function bridgeFetch(url, init = {}) {
  const method = init.method ?? 'GET'
  const body = init.body === undefined ? [] : [Buffer.from(String(init.body))]
  const req = Readable.from(body)
  req.url = String(url)
  req.method = method
  req.headers = {}
  const chunks = []
  const res = {
    status: 200,
    headers: {},
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(payload) { if (payload !== undefined) chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))) },
  }
  await handler(req, res)
  const bytes = Buffer.concat(chunks)
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
    text: async () => bytes.toString('utf8'),
  }
}
define('fetch', bridgeFetch)

const React = scratchRequire('react')
const { createRoot } = await import(pathToFileURL(scratchRequire.resolve('react-dom/client')).href)
const clientSource = await fs.readFile(join(pluginDir, 'client.js'), 'utf8')

/** Timers of the current "page"; a reload clears them, as leaving a page really does. */
let teardownPage = () => {}
function newPageTimers() {
  const live = new Set()
  const raw = { si: globalThis.setInterval, ci: globalThis.clearInterval, st: globalThis.setTimeout, ct: globalThis.clearTimeout }
  globalThis.setInterval = (...args) => { const id = raw.si(...args); live.add(id); return id }
  globalThis.setTimeout = (...args) => { const id = raw.st(...args); live.add(id); return id }
  globalThis.clearInterval = (id) => { live.delete(id); raw.ci(id) }
  globalThis.clearTimeout = (id) => { live.delete(id); raw.ct(id) }
  Object.assign(window, { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout, clearInterval: globalThis.clearInterval, clearTimeout: globalThis.clearTimeout })
  return () => { for (const id of live) { raw.ci(id); raw.ct(id) } live.clear() }
}

/**
 * Load the client bundle the way the shell does on a page load: a lazy CommonJS factory.
 * Calling this again models a page reload — every module-level variable starts over while
 * the host keeps its state.
 */
function loadPage() {
  teardownPage()
  teardownPage = newPageTimers()
  let definition = null
  window.__ModuleLoader__ = { load(value) { definition = value } }
  // The bundle is a plain script that registers itself on window.__ModuleLoader__.
  // eslint-disable-next-line no-new-func
  new Function(clientSource)()
  const client = definition.factory((name) => (name === '@deepseek-ai/dsh-client-ui-primitives' ? undefined : scratchRequire(name)))

  const dictionaries = {}
  const registered = {}
  const shell = { openTab: () => true, isExpanded: () => true, toggleExpanded() {} }
  const t = (key, ...args) => {
    const value = dictionaries.meetingRoom?.zh?.[key]
    return typeof value === 'function' ? value(...args) : typeof value === 'string' ? value : key
  }
  const ctx = {
    effect(run) { return run() },
    locale: { register(ns, tables) { dictionaries[ns] = tables; return () => {} }, bind: () => t },
    slots: {
      entries: () => [],
      inject(_slot, run) { run() },
      register(options, Component) { registered[`${options.name}:${options.key ?? options.id ?? ''}`] = { options, Component }; return () => {} },
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: shell,
    layout: { toggleSidebar() {}, selectPanel() {} },
    get: () => undefined,
    uiWorkspace: { openSession() {}, startSession() {}, openWorkspace: async () => {} },
  }
  client.apply(ctx)
  const panel = registered['sidebar.right.pane.tab:dsh-meeting-room']
  if (panel === undefined) throw new Error('meeting-room: the meeting panel did not register')
  return {
    async mount(sessionId) {
      const host = window.document.createElement('div')
      window.document.body.appendChild(host)
      const root = createRoot(host)
      root.render(React.createElement(panel.Component, { sessionId, t, ...panel.options.inject() }))
      await sleep(900)
      return { host, async unmount() { root.unmount(); await sleep(100) } }
    },
  }
}

const buttons = (host) => [...host.querySelectorAll('button')]
const buttonByText = (host, text) => buttons(host).find((button) => button.textContent.trim() === text)
const click = async (host, text) => {
  const button = buttonByText(host, text)
  if (button === undefined) { log(`  !! 没有找到按钮「${text}」`); return false }
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(60)
  return true
}
const panelState = (host) => ({
  status: (host.textContent.match(/已记录\s*\d+:\d+|未开始|正在启动麦克风…|识别中…/) ?? [''])[0],
  error: (host.textContent.match(/出错:[^出]*?(?=未开始|已记录|$)/) ?? [''])[0].replace(/\s+/g, ' ').slice(0, 110),
})

async function waitFor(predicate, ms, label) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const value = predicate()
    if (value) return value
    await sleep(100)
  }
  log(`  !! 等待超时（${ms}ms）：${label}`)
  return null
}

/** Deliver speech followed by a pause, which is what endpoints a cue. */
function speak(loudBlocks = 14, silentBlocks = 6) {
  const node = liveNodes.at(-1)
  if (node === undefined) { log('  !! 没有可以喂音的采集节点'); return }
  for (let index = 0; index < loudBlocks; index++) node.push(new Float32Array(2048).fill(0.2))
  for (let index = 0; index < silentBlocks; index++) node.push(new Float32Array(2048))
}

async function stopMeeting(view) {
  await click(view.host, '停止记录')
  await sleep(600)
  await click(view.host, '确认停止')
}

/**
 * Ask for a recording through the tool the skill uses, then wait for the panel to act.
 * @param sessionId - Conversation whose meeting should start.
 * @param label - Name used in the log and in a failure.
 * @param mustStart - False when this request is expected NOT to start a recording.
 * @returns the meeting that started recording, or null.
 */
async function askToRecord(sessionId, label, mustStart = true) {
  const agent = { agent: { session: { id: sessionId } } }
  const before = recordingFor(sessionId)?.id
  const answer = tools.meetingSession({ action: 'record' }, agent, hostCtx)
  log(`   record → ${answer}`)
  const live = await waitFor(() => { const found = recordingFor(sessionId); return found !== undefined && found.id !== before ? found : null }, mustStart ? 15000 : 4000, `${label}：新的录音开始`)
  if (mustStart) expect(live !== null, `${label}：新的录音开始`)
  return live
}

async function speakInto(meeting, label) {
  speak()
  const line = await waitFor(() => meeting.segments.length > 0, 12000, `${label}：实录出现`)
  expect(line !== null, `${label}：实录出现`)
}

/** Record, talk, stop: the meeting a later start has to recover from. */
async function recordAndStop(page, sessionId, label) {
  sessions.ensureMeetingForSession(hostCtx, { id: sessionId, header: { createdAt: Date.now() } })
  const view = await page.mount(sessionId)
  const first = await askToRecord(sessionId, label)
  if (first === null) return { view, first }
  await speakInto(first, label)
  await stopMeeting(view)
  await waitFor(() => recordingFor(sessionId) === undefined, 25000, `${label}：停止`)
  return { view, first }
}

const scenarios = {
  /** The plain path: stop one meeting, start the next in the same conversation, then in a new one. */
  async happy() {
    const page = loadPage()
    const { view, first } = await recordAndStop(page, 'session-happy', '第一场')
    if (first === null) return
    log('   停止以后，面板：', panelState(view.host))
    const second = await askToRecord('session-happy', '第二场（同一对话）')
    expect(second !== null && second.id !== first.id, '第二场是新的一场会议')
    log('   对话里的会议：', meetingsOf('session-happy'))
    await stopMeeting(view)
    await waitFor(() => recordingFor('session-happy') === undefined, 25000, '第二场：停止')
    await view.unmount()

    sessions.ensureMeetingForSession(hostCtx, { id: 'session-happy-2', header: { createdAt: Date.now() } })
    const next = await page.mount('session-happy-2')
    const third = await askToRecord('session-happy-2', '第三场（新对话）')
    expect(third !== null, '新对话里能开始录音')
    await stopMeeting(next)
    await waitFor(() => recordingFor('session-happy-2') === undefined, 25000, '第三场：停止')
    await next.unmount()
  },

  /** The microphone refuses on a later start (busy, unplugged, permission withdrawn). */
  async micfail() {
    const page = loadPage()
    const { view } = await recordAndStop(page, 'session-mic', '第一场')
    micFailures.add(micCalls + 1)
    log('   → 这一次麦克风被占用')
    const busy = await askToRecord('session-mic', '麦克风被占用的一次', false)
    if (busy !== null) {
      // A capture did start after all: the harness' failure did not land, so stop it again.
      await stopMeeting(view)
    } else {
      log('   面板：', panelState(view.host))
    }
    expect(busy === null && panelState(view.host).error !== '', '麦克风打不开时面板报错，而不是开始录音')
    expect(meetingsOf('session-mic').every((meeting) => meeting.recording === false), '麦克风打不开时宿主不留下「录音中」的会议')
    log('   → 麦克风恢复，再请求一次')
    const again = await askToRecord('session-mic', '麦克风恢复后')
    expect(again !== null, '麦克风恢复后能开始录音')
    if (again !== null) { await stopMeeting(view); await waitFor(() => recordingFor('session-mic') === undefined, 25000, '停止') }
    await view.unmount()
  },

  /** The page reloaded while a meeting was recording: the host used to think it still is. */
  async reload() {
    let page = loadPage()
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-reload', header: { createdAt: Date.now() } })
    let view = await page.mount('session-reload')
    const first = await askToRecord('session-reload', '第一场')
    if (first === null) return
    await speakInto(first, '第一场')
    log('   → 会议进行中页面刷新（麦克风随页面消失）')
    window.dispatchEvent(new window.Event('pagehide'))
    await sleep(400)
    await view.unmount()
    page = loadPage()
    view = await page.mount('session-reload')
    await sleep(600)
    const stale = recordingFor('session-reload') !== undefined
    expect(stale === false, '刷新后宿主不再认为上一场还在录音')
    log(`   刷新后宿主仍认为在录音：${stale}；面板：`, panelState(view.host))
    const status = tools.meetingSession({ action: 'status' }, { agent: { session: { id: 'session-reload' } } }, hostCtx)
    expect(status.includes('录音：已停止'), '刷新后 status 回报「已停止」')
    const second = await askToRecord('session-reload', '刷新之后')
    if (second !== null) { await stopMeeting(view); await waitFor(() => recordingFor('session-reload') === undefined, 25000, '停止') }
    await view.unmount()
  },

  /** The person switches to another conversation while one meeting is still recording. */
  async switchaway() {
    const page = loadPage()
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-sw-a', header: { createdAt: Date.now() } })
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-sw-b', header: { createdAt: Date.now() } })
    let view = await page.mount('session-sw-a')
    const first = await askToRecord('session-sw-a', '第一场（对话 A）')
    if (first === null) return
    await speakInto(first, '第一场')
    await view.unmount()
    log('   → A 还在录音，用户打开了对话 B')
    view = await page.mount('session-sw-b')
    const showsForeign = view.host.textContent.includes(first.segments[0]?.text ?? '§none§')
    expect(panelState(view.host).status === '未开始' && !showsForeign, 'B 的面板只显示 B 自己的会议')
    log(`   B 的面板：${panelState(view.host).status || '（空闲）'}；显示了 A 的实录：${showsForeign}`)
    const agentB = { agent: { session: { id: 'session-sw-b' } } }
    const answer = tools.meetingSession({ action: 'record' }, agentB, hostCtx)
    expect(answer.includes('另一场会议正在录音'), 'A 在录音时，B 的开始请求被明确拒绝')
    log(`   B 的 record → ${answer}`)
    expect(recordingFor('session-sw-b') === undefined, 'B 没有在背后另开采集')
    await view.unmount()

    log('   → 回到对话 A：录音还在，可以停止')
    view = await page.mount('session-sw-a')
    await sleep(500)
    expect(recordingFor('session-sw-a') === first, '回到 A 时录音仍在进行')
    await stopMeeting(view)
    await waitFor(() => recordingFor('session-sw-a') === undefined, 25000, 'A：停止')
    await view.unmount()

    view = await page.mount('session-sw-b')
    const second = await askToRecord('session-sw-b', 'A 停止之后，在 B 开始')
    if (second !== null) { await stopMeeting(view); await waitFor(() => recordingFor('session-sw-b') === undefined, 25000, 'B：停止') }
    await view.unmount()
  },
}

try {
  for (const name of scenarioList.split(',')) {
    currentScenario = name
    if (scenarios[name] === undefined) { failures.push(`${name}: 未知场景`); continue }
    console.log(`\n══ 场景：${name}`)
    await scenarios[name]()
    const printed = errors.splice(0).filter((line) => !/unique "key"|act\(|not wrapped/u.test(line))
    for (const line of printed.slice(0, 5)) console.log(`   console: ${line}`)
  }
} finally {
  await fs.rm(home, { recursive: true, force: true })
}

console.log(failures.length === 0 ? '\n全部通过' : `\n未通过：\n - ${failures.join('\n - ')}`)
process.exit(failures.length === 0 ? 0 : 1)
