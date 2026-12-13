/**
 * 界面冒烟：插件在界面上真的能看到「装的是哪个版本」。
 *
 * 为什么单独一个工具：`smoke.mjs` 只能断言源码里出现过哪些字符串；而「版本号是从宿主
 * `/version` 读来的、异步到位后才画上去」这件事，只有把真实组件挂起来才能证明。这个脚本
 * 用与 capture-harness 相同的办法（jsdom + 真实的 client.js），挂三处并断言：
 *
 *   - 右侧面板页签（`sidebar.right.pane.tab.title`）与插件首页标题旁（`main:meeting-room`）
 *     显示版本号
 *   - 左侧菜单行的投影文字（`sidebar.panellist` 的 label）只显示插件名称，不带版本号
 *     （用户反馈：名称变成「会议管理 · v0.1.0-preview.10」不对）
 *
 * 宿主的 `/version` 在这里是替身：`fetch` 固定回插件 `package.json` 的版本，因此断言的是
 * 「界面显示的就是包里那个版本」，而不是写死的字符串。
 *
 * 用法（在任意装有 jsdom、react、react-dom 的目录里运行，例如先 `npm i --no-save jsdom react react-dom`）：
 *   node <插件目录>/tools/version-badge.mjs [插件目录]
 * 任一断言不成立时退出码为 1。
 *
 * 本插件由博尔塔拉融媒体中心媒体传播与认知重点实验室制作。
 * 制作人：杨道泉　邮箱：yangdaoquan@qq.com
 * Copyright (c) 博尔塔拉融媒体中心媒体传播与认知重点实验室
 */
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginDir = process.argv[2] === undefined ? resolve(here, '..') : resolve(process.argv[2])
// The stand-ins are not dependencies of this package: resolve them from wherever this runs.
const scratchRequire = createRequire(join(process.cwd(), 'package.json'))
const jsdom = scratchRequire('jsdom')

const pkg = JSON.parse(await fs.readFile(join(pluginDir, 'package.json'), 'utf8'))
const VERSION = String(pkg.version)
if (VERSION === '' || VERSION === 'undefined') {
  console.error('package.json 里没有可用的版本号')
  process.exit(1)
}

const dom = new jsdom.JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
define('window', window)
define('document', window.document)
define('navigator', window.navigator)
define('localStorage', window.localStorage)
define('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
define('IS_REACT_ACT_ENVIRONMENT', false)
const EMPTY_PAGE = { meetings: [], total: 0, items: [], records: [], configured: [], people: [], departments: [], scores: [], documents: [] }
define('fetch', async (url) => {
  const body = String(url).includes('/version')
    ? { version: VERSION, name: pkg.name, author: typeof pkg.author === 'string' ? pkg.author : '' }
    : EMPTY_PAGE
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
})

const React = scratchRequire('react')
const { createRoot } = await import(pathToFileURL(scratchRequire.resolve('react-dom/client')).href)
const clientSource = await fs.readFile(join(pluginDir, 'client.js'), 'utf8')
let definition = null
window.__ModuleLoader__ = { load(value) { definition = value } }
// The bundle is a plain script that registers itself on window.__ModuleLoader__.
// eslint-disable-next-line no-new-func
new Function(clientSource)()
const client = definition.factory((name) => (name === '@deepseek-ai/dsh-client-ui-primitives' ? undefined : scratchRequire(name)))

const dictionaries = {}
const registered = {}
const t = (key) => {
  const value = dictionaries.meetingRoom?.zh?.[key]
  return typeof value === 'string' ? value : key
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
  sidebarRight: { openTab: () => true, isExpanded: () => true, toggleExpanded() {} },
  layout: { toggleSidebar() {}, selectPanel() {} },
  get: () => undefined,
  uiWorkspace: { openSession() {}, startSession() {}, openWorkspace: async () => {} },
}
client.apply(ctx)

const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push([name, ok])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || extra === '' ? '' : ` — ${extra}`}`)
}

/** 挂一个已注册的组件，等它异步取到版本，读回文本后卸载。 */
async function mount(entryKey, props) {
  const entry = registered[entryKey]
  if (entry === undefined) throw new Error(`没有注册 ${entryKey}`)
  const host = window.document.createElement('div')
  window.document.body.appendChild(host)
  const root = createRoot(host)
  root.render(React.createElement(entry.Component, { t, ...(entry.options.inject?.() ?? {}), ...props }))
  await sleep(400)
  const text = host.textContent
  root.unmount()
  host.remove()
  return text
}

const tag = `v${VERSION}`

// 1) 插件首页（左侧菜单「会议管理」打开的页面）标题旁
const hub = await mount('main:meeting-room', {
  useSessions: (select) => { try { return select({ byId: {} }) } catch { return '' } },
  usePanelInfo: (select) => { try { return select({ activePanelId: null }) } catch { return false } },
  openConversation: () => true,
  openMeetingPanel: () => true,
  startConversation: () => true,
})
check('插件首页标题旁显示版本号', hub.includes(tag), hub.slice(0, 80))

// 2) 右侧面板页签
const tabTitle = await mount('sidebar.right.pane.tab.title:dsh-meeting-room', {
  useTabInfo: () => ({ tab: { title: '会议记录' } }),
})
check('右侧面板页签显示版本号', tabTitle.includes('会议记录') && tabTitle.includes(tag), tabTitle.slice(0, 80))

// 3) 左侧菜单行的投影文字（label thunk）：它是插件的名称，只显示名称，不带版本号
const label = registered['sidebar.panellist:meeting-room']?.options?.label?.()
check('左侧菜单行只显示名称，不带版本号', label === '会议管理' && !label.includes(tag), String(label))

const failed = results.filter(([, ok]) => !ok)
console.log(failed.length === 0 ? '\n全部通过' : `\n未通过：${failed.map(([name]) => name).join(' / ')}`)
process.exit(failed.length === 0 ? 0 : 1)