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
 *       | switchaway（录音时切换到别的对话）| silent（只有绝对静音、巡检弹卡并换设备）
 *       | norec（有音频但识别不出字）| speechstuck（语音识别服务没有加载：说出原因而不是回到「未开始」）
 *       | speechlate（语音输入组件没启用：启用后自动开始）| inkmissing（插件自己缺依赖：手写面板一打开就说明白）
 *       　　默认全部。任一场景失败时退出码为 1。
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
const [pluginDir = resolve(here, '..'), scenarioList = 'happy,micfail,reload,switchaway,silent,norec,speechstuck,speechlate,inkmissing'] = process.argv.slice(2)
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
/** When set, the fake recogniser returns no text — a model that hears audio and produces nothing. */
let speechReturnsNothing = false
const fakeSpeech = {
  resolve: ({ audio }) => ({ audio }),
  transcribe: async () => { chunkCalls += 1; await sleep(20); return { text: speechReturnsNothing ? '' : `第${chunkCalls}句话。` } },
  snapshot: () => ({ providers: [{ id: 'fake', preparation: { phase: 'ready' } }], selection: { providerId: 'fake', language: 'zh' } }),
  prepare() {},
}
/**
 * The speech service as far as the host is concerned: `undefined` models a DSH whose
 * `speechToText` never loaded (the situation behind "准备中… then 未开始").
 */
let speechService = fakeSpeech
/** Stand-in for the plugin manager: what the voice-input bundle and its rows look like. */
const speechManager = {
  /** Whether the bundle is in the profile's selection. */
  enabled: true,
  /** Whether its rows are loaded (false models rows DSH refused to load). */
  rowsActive: true,
  enables: 0,
  onEnable: null,
  listBundles: async () => [{ name: '@deepseek-ai/dsh-experimental-voice-input-bundle', enabled: speechManager.enabled, version: '0.2.2-rc.5' }],
  listPlugins: async () => [{ entryId: 'include:speech-to-text', moduleName: '@deepseek-ai/dsh-experimental-speech-to-text', enabled: speechManager.rowsActive, fiberPhase: speechManager.rowsActive ? 'active' : null }],
  setBundleEnabled: async () => {
    speechManager.enables += 1
    speechManager.enabled = true
    if (speechManager.onEnable !== null) await speechManager.onEnable()
    return { application: 'applied', changed: true }
  },
}
const hostCtx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) {
    if (name === 'speechToText') return speechService
    if (name === 'pluginManager') return speechManager
    // The temporary DSH_HOME stands in for the profile directory. The Desktop launcher also
    // hands the Host its bundled package manager; `inkmissing` supplies a stand-in for it.
    if (name === 'profileContext') return { dir: home, packageManager: profileFacts.packageManager }
    if (name === 'sessionController') return { prompt: async () => {} }
    return undefined
  },
}
/** The launcher's package manager as the Desktop host would hand it over; absent by default. */
const profileFacts = { packageManager: undefined }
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
// jsdom ships no 2D canvas: without a context the handwriting pad throws while redrawing.
// The pad only needs the drawing calls not to fail, so every method is a no-op.
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  const context = new Proxy({}, {
    get: (target, key) => (typeof target[key] === 'undefined' ? () => {} : target[key]),
    set: (target, key, value) => { target[key] = value; return true },
  })
  return context
}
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

/**
 * Shorten the capture-check timings (in seconds) through the real settings route, so a
 * scenario that exercises the watchdog need not wait the real ten and twenty seconds. The
 * panel reads the settings when it mounts, exactly as it does for a person who changed them
 * under Meeting management → Settings; the judgement itself is untouched.
 * @param seconds - What both timings are set to.
 */
async function setCaptureTiming(seconds) {
  const response = await bridgeFetch('/meeting-room/transcript', {
    method: 'POST',
    body: JSON.stringify({ captureFirstSeconds: seconds, captureWindowSeconds: seconds }),
  })
  if (!response.ok) throw new Error(`setting the capture timing failed: ${response.status}`)
}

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
    /** Every slot entry this page registered, by `name:key`; scenarios mount extras from it. */
    registered,
    /** The page's own copy of the locale function, for the extra components a scenario mounts. */
    t,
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

  /**
   * 录音在跑，但麦克风送来的全是绝对静音（被静音、选错设备、设备坏了）。
   *
   * 这是本次要防的「静默失败」：时钟在走、按钮正常，实录一个字都没有，人要到会议结束才发现。
   * 巡检的两个时间通过真实的设置接口都改成 1 秒（默认首次 10 秒、之后 20 秒），此外全部是真实逻辑。
   * 先正常说两句、再让麦克风变哑——整场累计的判据会被开头那几句「糊住」，只有按窗口判才能发现中途失效。
   */
  async silent() {
    await setCaptureTiming(1)
    speechReturnsNothing = false
    const page = loadPage()
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-silent', header: { createdAt: Date.now() } })
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-elsewhere', header: { createdAt: Date.now() } })
    const view = await page.mount('session-silent')
    const meeting = await askToRecord('session-silent', '静音的一场')
    if (meeting === null) { await view.unmount(); return }
    // 开头一切正常：说话、出字。
    await speakInto(meeting, '静音：开场')
    // 然后麦克风变哑：数据块还在流，但每一块都是 0。
    const feeding = setInterval(() => speak(0, 12), 200)
    const card = await waitFor(() => view.host.textContent.includes('录音采集异常'), 25000, '静音：提示卡出现')
    clearInterval(feeding)
    expect(card !== null, '一个检测窗口内没有有效音频时弹出提示卡（哪怕开头是正常的）')
    const question = await waitFor(() => view.host.textContent.includes('这场会议是否已经开始了'), 5000, '静音：先问会议是否开始')
    expect(question !== null, '提示卡先问「这场会议是否已经开始了」')
    expect(view.host.textContent.includes('绝对静音'), '提示卡说出「绝对静音」这个具体原因')
    log('   提示卡标题：', (view.host.textContent.match(/录音采集异常[：:][^按]*/) ?? [''])[0].slice(0, 60))

    // 人切到了别的对话：那里也要知道有一场录音出事了。
    await view.unmount()
    const elsewhere = await page.mount('session-elsewhere')
    const told = await waitFor(() => elsewhere.host.textContent.includes('另一场会议正在录音，但采集异常'), 5000, '静音：别的对话也提示')
    expect(told !== null, '切到别的对话时，面板照样提示「另一场会议正在录音，但采集异常」')
    let revealed = ''
    const header = page.registered['conversation.session.header.actions:meeting-room.open']
    expect(header !== undefined, '标题栏按钮已注册')
    const headerHost = window.document.createElement('div')
    window.document.body.appendChild(headerHost)
    const headerRoot = createRoot(headerHost)
    headerRoot.render(React.createElement(header.Component, {
      t: page.t,
      ...header.options.inject(),
      reveal: (id) => { revealed = id },
    }))
    await sleep(400)
    expect(headerHost.textContent.includes('录音异常'), '标题栏的「会议记录」按钮变成「录音异常」')
    headerHost.querySelector('button').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(100)
    expect(revealed === 'session-silent', '点标题栏按钮会跳到正在录音的那场会议所在对话')
    headerRoot.unmount()
    headerHost.remove()
    await elsewhere.unmount()

    // 回到录音的对话，先答「还没开始」：卡片收起，状态行留一行可点的提醒。
    const back = await page.mount('session-silent')
    await sleep(400)
    expect(back.host.textContent.includes('录音采集异常'), '回到录音的对话，提示卡还在')
    await click(back.host, '还没开始，继续等')
    expect(!back.host.textContent.includes('这场会议是否已经开始了'), '答「还没开始」后不再追问')
    const quietLine = back.host.querySelector('span[title*="没有检测到有效的声音"]')
    expect(quietLine !== null, '状态行保留一行「尚未检测到…」的提醒')
    if (quietLine !== null) {
      quietLine.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await sleep(200)
    }
    const checklist = await waitFor(() => back.host.textContent.includes('声音设置'), 5000, '静音：硬件排查清单')
    expect(checklist !== null, '点状态行的提醒，直接给出麦克风排查清单')

    const micBefore = micCalls
    await click(back.host, '重新获取麦克风')
    const reacquired = await waitFor(() => micCalls > micBefore, 5000, '静音：重新获取麦克风')
    expect(reacquired !== null, '「重新获取麦克风」真的重开设备，而不是只换一行提示')
    expect(recordingFor('session-silent') === meeting, '换设备不会结束这场会议')
    log('   重取麦克风后仍在录同一场：', recordingFor('session-silent') === meeting)
    // 设备修好：说话就该出字，提示卡与提醒行都撤下。
    await speakInto(meeting, '静音：修好之后')
    expect(!back.host.textContent.includes('录音采集异常'), '恢复出字后提示卡自动撤下')
    expect(back.host.querySelector('span[title*="没有检测到有效的声音"]') === null, '恢复出字后提醒行也撤下')
    await stopMeeting(back)
    await waitFor(() => recordingFor('session-silent') === undefined, 25000, '静音：停止')
    await back.unmount()
    await setCaptureTiming(10)
    await bridgeFetch('/meeting-room/transcript', { method: 'POST', body: JSON.stringify({ captureWindowSeconds: 20 }) })
  },

  /**
   * 录音在跑，音频也到了，但识别一直不出字（模型坏了、语言不对、输入其实是噪声）。
   * 这是「没有有效录音」的另一半：不是没声音，是声音没有变成文字。
   */
  async norec() {
    await setCaptureTiming(1)
    speechReturnsNothing = true
    const page = loadPage()
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-norec', header: { createdAt: Date.now() } })
    const view = await page.mount('session-norec')
    const meeting = await askToRecord('session-norec', '有声音没文字的一场')
    if (meeting === null) { await view.unmount(); return }
    const feeding = setInterval(() => speak(14, 6), 500)
    const card = await waitFor(() => view.host.textContent.includes('录音采集异常'), 30000, '不出字：提示卡出现')
    clearInterval(feeding)
    expect(card !== null, '有音频但识别不出文字时弹出提示卡')
    expect(view.host.textContent.includes('识别不出任何文字'), '提示卡说出「有音频但识别不出文字」')
    log('   提示卡标题：', (view.host.textContent.match(/录音采集异常[：:][^按]*/) ?? [''])[0].slice(0, 60))
    // 识别恢复后，提示卡撤下，实录继续。
    speechReturnsNothing = false
    await speakInto(meeting, '不出字：识别恢复之后')
    expect(!view.host.textContent.includes('录音采集异常'), '识别恢复出字后提示卡自动撤下')
    await stopMeeting(view)
    await waitFor(() => recordingFor('session-norec') === undefined, 25000, '不出字：停止')
    await view.unmount()
    await setCaptureTiming(10)
    await bridgeFetch('/meeting-room/transcript', { method: 'POST', body: JSON.stringify({ captureWindowSeconds: 20 }) })
  },

  /**
   * 用户原话：点「开始记录」出现「正在准备语音识别…」，几秒后变回「未开始」。
   * 根因不是模型没下载，而是语音识别服务没有加载：语音输入组件已启用，但 profile 里留着
   * 一份旧版本副本，被 DSH 拒绝加载。面板必须说出这个原因，而不是无声地回到「未开始」。
   */
  async speechstuck() {
    const page = loadPage()
    speechService = undefined
    speechManager.enabled = true
    speechManager.rowsActive = false
    speechManager.enables = 0
    const stale = join(home, 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text')
    await fs.mkdir(stale, { recursive: true })
    await fs.writeFile(join(stale, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-experimental-speech-to-text', version: '0.2.0-rc.2' }), 'utf8')
    try {
      sessions.ensureMeetingForSession(hostCtx, { id: 'session-stuck', header: { createdAt: Date.now() } })
      const view = await page.mount('session-stuck')
      await sleep(600)
      const live = await askToRecord('session-stuck', '语音识别服务没有加载时的一次开始', false)
      expect(live === null, '服务没有加载时不会开始录音')
      await sleep(800)
      const text = view.host.textContent
      expect(text.includes('0.2.0-rc.2') && text.includes('0.2.2-rc.5'), '面板说出「配置里的版本与当前 DSH 不一致」')
      expect(text.includes('出错'), '失败原因显示在面板上，不再被帮助提示挡住')
      expect(speechManager.enables === 0, '组件已经启用时不再重复启用')
      const trace = await fs.readFile(join(home, 'meeting-room', 'speech.log'), 'utf8').catch(() => '')
      expect(trace.includes('service-missing') && trace.includes('stale-copy'), '诊断结果写进了 speech.log')
      log('   面板：', panelState(view.host))
      await view.unmount()
    } finally {
      speechService = fakeSpeech
      speechManager.rowsActive = true
      await fs.rm(join(home, 'node_modules'), { recursive: true, force: true })
    }
  },

  /** 语音输入组件没启用：启用后要等一会儿服务才出现，之后录音自己开始。 */
  async speechlate() {
    const page = loadPage()
    speechService = undefined
    speechManager.enabled = false
    speechManager.rowsActive = false
    speechManager.enables = 0
    speechManager.onEnable = async () => {
      await sleep(3000)
      speechService = fakeSpeech
      speechManager.rowsActive = true
    }
    try {
      await recordAndStop(page, 'session-late', '启用语音输入之后的第一场')
      expect(speechManager.enables === 1, '组件没启用时只启用一次')
    } finally {
      speechManager.onEnable = null
    }
  },

  /**
   * 以目录链接方式安装时插件自己声明的依赖没有装（onnxruntime-node、pinyin-pro）。
   * 复现台里的插件目录没有 node_modules，临时的 profile 里也没有，正是这种情况。
   * 以前唯一的迹象是写完字点「识别为文字」后一句英文的找不到模块。
   */
  async inkmissing() {
    // 这台机器可能已经在插件目录里装过依赖（点过安装按钮，或手动执行过 pnpm install）。
    // 让「插件目录旁边」这一次查找落空，这个场景才能稳定复现缺少依赖的状态。
    const { setRuntimeBesidePluginLookup } = await import(pathToFileURL(join(pluginDir, 'host-handwriting.js')).href)
    setRuntimeBesidePluginLookup(() => { throw new Error('not installed beside this plugin (harness)') })
    const { setPinyinBesidePluginLookup } = await import(pathToFileURL(join(pluginDir, 'host-tools.js')).href)
    setPinyinBesidePluginLookup(() => { throw new Error('not installed beside this plugin (harness)') })
    const page = loadPage()
    sessions.ensureMeetingForSession(hostCtx, { id: 'session-ink', header: { createdAt: Date.now() } })
    const view = await page.mount('session-ink')
    const opened = await click(view.host, '手写笔记')
    expect(opened, '面板上有「手写笔记」入口')
    const explained = await waitFor(() => (view.host.textContent.includes('手写识别暂时用不了') ? true : null), 6000, '手写面板说明手写识别用不了')
    if (explained !== true) log('   面板上的按钮：', buttons(view.host).map((button) => `${button.textContent.trim()}${button.disabled ? '(停用)' : ''}`).join(' | '))
    expect(explained === true, '一打开手写面板就说明手写识别用不了，不用等到写完字点识别')
    const text = view.host.textContent
    expect(text.includes('pnpm install') && text.includes('cd "'), '说明里带着修复命令和插件目录')
    expect(text.includes('术语订正需要的组件也没有安装'), '拼音组件也缺失时一并说明')
    const recognize = buttonByText(view.host, '识别为文字')
    expect(recognize !== undefined && recognize.disabled === true, '缺组件时「识别为文字」按钮停用')
    // 一键安装：替身的 pnpm 不碰真实的插件目录，只在临时的 profile 目录里放上手写运行库的空壳，
    // 然后照常输出一行进度并以 0 退出——宿主复查时就能在 profile 目录里解析到它。
    const fakePnpm = join(home, 'fake-pnpm.mjs')
    const fakeLog = join(home, 'fake-pnpm.log')
    await fs.writeFile(fakePnpm, [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'",
      "import { join, dirname } from 'node:path'",
      "import { fileURLToPath } from 'node:url'",
      "const here = dirname(fileURLToPath(import.meta.url))",
      "appendFileSync(join(here, 'fake-pnpm.log'), process.argv.slice(2).join(' ') + '\\n')",
      "console.log('Progress: resolved 2, downloaded 2, added 2')",
      "const target = join(here, 'node_modules', 'onnxruntime-node')",
      "mkdirSync(target, { recursive: true })",
      "writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', version: '0.0.0-test', main: 'index.js' }))",
      "writeFileSync(join(target, 'index.js'), '')",
    ].join('\n'), 'utf8')
    profileFacts.packageManager = { command: process.execPath, args: [fakePnpm], env: {} }
    try {
      const installButton = buttonByText(view.host, '安装缺少的组件')
      expect(installButton !== undefined, '说明里有「安装缺少的组件」按钮')
      const clicked = await click(view.host, '安装缺少的组件')
      expect(clicked, '点得动「安装缺少的组件」')
      const installed = await waitFor(() => (view.host.textContent.includes('缺少的组件已经安装') ? true : null), 12000, '装完之后说明换成确认')
      if (installed !== true) {
        const start = view.host.textContent.indexOf('修复方法')
        log('   说明卡片现在显示：', JSON.stringify(view.host.textContent.slice(start, start + 400)))
      }
      expect(installed === true, '装完之后：说明卡片换成「已经安装」，并提醒术语订正要重启才生效')
      expect(view.host.textContent.includes('重启 Harness'), '提醒术语订正的拼音组件要重启才生效')
      expect(!view.host.textContent.includes('手写识别暂时用不了'), '装完之后「手写识别暂时用不了」的说明消失')
      expect((await fs.readFile(fakeLog, 'utf8')).trim() === 'install --ignore-scripts --reporter=append-only --config.confirm-modules-purge=false --config.auto-install-peers=false', '按钮执行的是固定的 install 命令')
      // Nothing is drawn, so the button stays disabled for that reason; what must be gone is
      // the "unavailable" reason it carried while the component was missing.
      const after = buttonByText(view.host, '识别为文字')
      expect(after !== undefined && after.getAttribute('title') !== '手写识别暂时用不了', '装完之后「识别为文字」不再因为缺组件而停用')
    } finally {
      profileFacts.packageManager = undefined
      setRuntimeBesidePluginLookup(null)
      setPinyinBesidePluginLookup(null)
    }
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
