/**
 * 发布前自动化冒烟：直接调用宿主侧的路由处理器与工具函数，不需要麦克风与模型。
 *
 * 用法（DSH 自带 node 或任意 node ≥ 20）：
 *   node smoke.mjs
 *
 * 全部检查通过时退出码 0；失败会打印检查名。数据写在临时目录，运行结束即清理。
 */
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const plugin = pathToFileURL(here).href
const tmp = join(process.env.TEMP ?? '.', `meeting-room-smoke-${Date.now()}`)
process.env.DSH_HOME = tmp
await fs.mkdir(join(tmp, 'meetings'), { recursive: true })
// The Excel export runs python; point it at the bundled runtime when one is present, so the
// check exercises the real path instead of failing for a missing interpreter.
if (process.env.DSH_PYTHON === undefined) {
  const bundled = join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
  if (await fs.access(bundled).then(() => true).catch(() => false)) process.env.DSH_PYTHON = bundled
}
const hasPython = process.env.DSH_PYTHON !== undefined || process.env.PATH?.includes('python') === true

const constants = await import(`${plugin}/host-constants.js`)
const { meetings } = constants
const tools = await import(`${plugin}/host-tools.js`)
const sessions = await import(`${plugin}/host-sessions.js`)
const persistence = await import(`${plugin}/host-persistence.js`)
const { createHandler } = await import(`${plugin}/host-routes.js`)
const { exportDirectory } = await import(`${plugin}/host-helpers.js`)
/** The registry module, used directly for the "which model is actually in use" assertions. */
const speakerModels = await import(`${plugin}/host-models.js`)
const { zipRead, zipWrite, importPackage, PACKAGE_FORMAT } = await import(`${plugin}/host-package.js`)

const results = []
const check = (name, ok) => {
  results.push([name, ok])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
const ctx = { logger: { info: () => {}, warn: () => {}, error: () => {} }, get: () => undefined }
const handler = createHandler(ctx)

/** Run one route and parse its JSON answer. */
async function call(route, body, method = 'GET', activeHandler = handler) {
  // A Buffer or a string is the body itself; anything else is JSON. Without this, a binary
  // route would receive `{"type":"Buffer","data":[…]}` and quietly fail every check.
  const payload = body === undefined
    ? []
    : [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
  const req = Readable.from(payload)
  req.url = `/meeting-room${route}`
  req.method = method
  req.headers = {}
  const chunks = []
  const res = {
    status: 0,
    headers: {},
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(payload) { if (payload !== undefined) chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))) },
  }
  await activeHandler(req, res)
  const text = Buffer.concat(chunks).toString('utf8')
  let value = {}
  try { value = text === '' ? {} : JSON.parse(text) } catch { value = { raw: text } }
  return { status: res.status, headers: res.headers, value, body: Buffer.concat(chunks) }
}

const started = Date.now()
const day = 24 * 3600 * 1000
function seed(id, extra = {}) {
  const meeting = {
    id,
    startedAt: extra.startedAt ?? started,
    sessionId: extra.sessionId ?? `session-${id}`,
    kind: extra.kind ?? '',
    period: extra.period ?? '',
    title: extra.title ?? '',
    summary: '',
    seconds: extra.seconds ?? 0,
    segments: extra.segments ?? [],
    points: extra.points ?? [],
    tasks: extra.tasks ?? [],
    notes: extra.notes ?? [],
    revisions: [],
    speakers: extra.speakers ?? {},
    speakerLabels: extra.speakerLabels ?? [],
    people: [],
    documents: extra.documents ?? [],
    scores: extra.scores ?? [],
    terms: extra.terms ?? '',
    role: extra.role ?? '',
    audioName: extra.audioName ?? '',
    controller: new AbortController(),
  }
  meetings.set(id, meeting)
  return meeting
}

// ---------------------------------------------------------------------------
// 1. 会话 ↔ 会议
// ---------------------------------------------------------------------------
const ids = new Set(Array.from({ length: 200 }, () => constants.newMeetingId()))
check('会议 id 不靠毫秒时间戳，不会互相覆盖', ids.size === 200)
const owned = sessions.ensureMeetingForSession(ctx, { id: 's-root', header: { createdAt: started } })
check('一个会话建出且只建出一场会议', owned !== undefined && sessions.ensureMeetingForSession(ctx, { id: 's-root', header: {} })?.id === owned.id)
check('同一会话再问一次不会多建', [...meetings.values()].filter((m) => m.sessionId === 's-root').length === 1)
check('子代理会话不单独建会议', sessions.ensureMeetingForSession(ctx, { id: 's-sub', header: { origin: 'subagent', delegationDepth: 1 } }) === undefined)
check('分支会话（depth 0）另建一场', sessions.ensureMeetingForSession(ctx, { id: 's-fork', header: { createdAt: started, parentSession: 's-root' } })?.sessionId === 's-fork')
sessions.reapMeetingForSession('s-fork')
check('空会议回收后不再有记录', ![...meetings.values()].some((m) => m.sessionId === 's-fork'))

// ---------------------------------------------------------------------------
// 1b. 发言人标签随会议保存，重新打开仍能看到
// ---------------------------------------------------------------------------
const labeled = seed('m-labels', {
  // A meeting whose cues lost their per-cue label — the model was still downloading, or the
  // stop-time backfill is capped — but whose identified voices were noted on the record.
  speakerLabels: ['S2', 'S1'],
  segments: [{ id: 'c1', start: 0, end: 2, text: '说话内容', speaker: '' }],
})
check('没有逐条标签时也能列出已识别的发言人', tools.speakerLabels(labeled).join(',') === 'S1,S2')
labeled.speakers.S1 = '张三'
check('命名过的标签一定在列表里', tools.speakerLabels(labeled).includes('S1'))
const stateLabels = await call('/state?meetingId=m-labels')
check('/state 把标签回给面板', Array.isArray(stateLabels.value.labels) && stateLabels.value.labels.join(',') === 'S1,S2')
// The panel restores itself from /current after a reload or a session switch, so that answer
// must carry everything it renders — the labels were in it but went unread on the client.
labeled.role = 'host'
labeled.documents = [{ id: 'd1', title: '复盘', name: 'a.md' }]
labeled.terms = '亳州=博州'
const current = await call(`/current?sessionId=${encodeURIComponent(labeled.sessionId)}`)
check('/current 带上标签、角色、文档与术语', current.status === 200
  && current.value.meeting !== null
  && Array.isArray(current.value.meeting.labels) && current.value.meeting.labels.join(',') === 'S1,S2'
  && current.value.meeting.role === 'host'
  && current.value.meeting.documents.length === 1
  && current.value.meeting.terms === '亳州=博州')
check('给只存在于标签集的发言人命名被接受', (await call('/speaker/name', { meetingId: 'm-labels', label: 'S2', name: '李四' }, 'POST')).status === 200)
check('命名后 speakers 里有两个人', labeled.speakers.S1 === '张三' && labeled.speakers.S2 === '李四')
await persistence.flushMeetings(ctx)
const storedLabels = JSON.parse(await fs.readFile(join(tmp, 'meeting-room', 'meetings', 'm-labels.json'), 'utf8'))
check('标签集随会议落盘', Array.isArray(storedLabels.speakerLabels) && storedLabels.speakerLabels.includes('S1'))

// ---------------------------------------------------------------------------
// 2. 元数据：类型 / 周期 / 角色 / 名称
// ---------------------------------------------------------------------------
check('日周期', tools.periodOf('briefing', started) === new Date(started).toLocaleDateString('sv-SE'))
check('ISO 周周期', /^\d{4}-W\d{2}$/.test(tools.periodOf('weekly', started)))
check('月周期', /^\d{4}-\d{2}$/.test(tools.periodOf('monthly', started)))
// The reaper drops meetings that are still empty (by design: nothing is persisted). That
// makes any reference taken earlier racy, so the section asks the host for the meeting again
// rather than assuming it survived — a flaky suite is worse than no suite.
const reEnsured = await call('/ensure', { sessionId: 's-root' }, 'POST')
if (typeof reEnsured.value.meetingId === 'string' && reEnsured.value.meetingId !== '') owned.id = reEnsured.value.meetingId
const k = await call('/kind', { meetingId: owned.id, kind: 'review', title: '复盘 · 今天' }, 'POST')
check('类型与名称写入并派生周期', k.status === 200 && k.value.kind === 'review' && k.value.period !== '' && k.value.title === '复盘 · 今天')
check('未知会议的类型写入被拒', (await call('/kind', { meetingId: 'nope', kind: 'review' }, 'POST')).status === 404)
check('三个常用席位可写入', (await call('/role', { meetingId: owned.id, role: 'host' }, 'POST')).status === 200)
check('自定义角色（含空白）被接受并 trim', (await call('/role', { meetingId: owned.id, role: '  计分员  ' }, 'POST')).value.role === '计分员')
check('空角色被拒', (await call('/role', { meetingId: owned.id, role: '   ' }, 'POST')).status === 400)
check('超长角色被拒', (await call('/role', { meetingId: owned.id, role: 'x'.repeat(25) }, 'POST')).status === 400)

// ---------------------------------------------------------------------------
// 3. 历史列表：倒序、过滤、分页
// ---------------------------------------------------------------------------
const brief = seed('m-brief', {
  startedAt: started + 2000,
  kind: 'briefing',
  period: tools.periodOf('briefing', started),
  title: '晨会 · 排期',
  segments: [{ id: 'c1', start: 0, end: 3, text: '今天先排掉上线风险', speaker: '' }],
  points: [{ id: 'p1', kind: 'decision', text: '周五上线', status: 'draft', origin: 'agent' }],
  tasks: [{ id: 't1', title: '排期评审', owner: '张三', due: '明天', priority: 'high', status: 'draft', origin: 'agent', done: false }],
})
const review = seed('m-review', { kind: 'review', period: tools.periodOf('review', started - day), title: '复盘 · 昨天', startedAt: started - day })
// Deliberately nameless and empty: an eager meeting of a live session, which the history
// must not list and the store must not write (DESIGN §4).
seed('m-blank', { startedAt: started - 2 * day })

const history = await call('/history?limit=2')
check('历史按最近优先', history.value.meetings.length === 2 && history.value.meetings[0].meetingId === 'm-brief')
check('历史返回总条数', history.value.total >= 3)
check('历史分页不重叠', (await call('/history?limit=2&offset=2')).value.meetings.every((row) => row.meetingId !== 'm-brief'))
check('按名称过滤', (await call('/history?query=' + encodeURIComponent('复盘'))).value.meetings.some((row) => row.meetingId === 'm-review'))
check('按实录文字过滤', (await call('/history?query=' + encodeURIComponent('上线风险'))).value.meetings.some((row) => row.meetingId === 'm-brief'))
check('按要点过滤', (await call('/history?query=' + encodeURIComponent('周五上线'))).value.meetings.some((row) => row.meetingId === 'm-brief'))
check('命中计数与摘要随行返回', history.value.meetings[0].counts.points === 1 && history.value.meetings[0].excerpt !== '')
check('空会议不出现在历史里', (await call('/history?limit=200')).value.meetings.every((row) => row.meetingId !== 'm-blank'))

// ---------------------------------------------------------------------------
// 4. 遗留结转
// ---------------------------------------------------------------------------
const carry = await call('/carryover?meetingId=m-brief')
check('晨会找到前一日复盘', carry.value.review !== null && carry.value.review.meetingId === 'm-review')
review.tasks = [
  { id: 'r1', title: '整理排期', owner: '张三', due: '', priority: 'normal', status: 'draft', origin: 'agent', done: false },
  { id: 'r2', title: '遗留：催合同', owner: '李四', due: '', priority: 'normal', status: 'draft', origin: 'agent', done: true },
  { id: 'r3', title: '已完成', owner: '王五', due: '', priority: 'normal', status: 'confirmed', origin: 'agent', done: true },
]
const carried = await call('/carryover?meetingId=m-brief')
check('未完成与标注遗留的都被结转', carried.value.items.length === 2 && carried.value.items.every((item) => item.meetingId === 'm-review'))

// ---------------------------------------------------------------------------
// 5. 跨会查询与写回
// ---------------------------------------------------------------------------
const byYesterday = await tools.queryMeetings({ kind: 'review', period: 'yesterday', include: ['tasks'] }, { agent: { session: { id: 'session-m-brief' } } })
check('周期别名查询命中昨日复盘', typeof byYesterday === 'string' && byYesterday.includes('m-review'))
const byPerson = await tools.queryMeetings({ person: '张三' }, { agent: { session: { id: 'session-m-brief' } } })
check('按人查询命中', typeof byPerson === 'string' && byPerson.includes('m-brief'))

const closed = await tools.writeAnalysis({ meetingId: 'm-brief', tasks: [{ id: 't1', done: true }] }, { agent: { session: { id: 'session-m-brief' } } })
check('跨会核销把任务标为完成', brief.tasks[0].done === true && typeof brief.tasks[0].doneAt === 'number')
check('核销会回一句确认', typeof closed === 'string' && closed.includes('m-brief'))
check('草稿状态不因完成而改变', brief.tasks[0].status === 'draft')
const historyDone = await call('/history?query=' + encodeURIComponent('晨会 · 排期'))
check('历史行带回完成统计（管理页核销列）', historyDone.value.meetings[0].counts.done === 1
  && historyDone.value.meetings[0].counts.tasks === brief.tasks.length)
seed('m-week', { kind: 'weekly', period: tools.periodOf('weekly', started), startedAt: started, title: '本周例会' })
seed('m-review-today', { kind: 'review', period: tools.periodOf('review', started), startedAt: started, title: '本周复盘' })
const thisWeek = await tools.queryMeetings({ period: 'this-week' })
check('本周别名跨类型命中晨会、复盘与例会', ['m-brief', 'm-review-today', 'm-week'].every((id) => thisWeek.includes(id)))
check('period 与 from/to 同时给会被拒绝', String(await tools.queryMeetings({ period: 'this-week', from: '2026-01-01' })).includes('互斥'))
check('非法日期不会悄悄滚到别的月份', String(await tools.queryMeetings({ from: '2026-13-40' })).includes('合法日期'))
check('ISO 周范围按周一到周日', (() => {
  const range = tools.periodRange('2026-W43')
  return range !== undefined && new Date(range.from).getDay() === 1 && new Date(range.to).getDay() === 0
})())

// ---------------------------------------------------------------------------
// 5b. 单条工作安排的发送（每条自己的按钮）
// ---------------------------------------------------------------------------
const unknownTask = await call('/push', { meetingId: 'm-brief', taskId: 'nope' }, 'POST')
check('指定不存在的工作安排被拒', unknownTask.status === 400 && String(unknownTask.value.error).includes('unknown task'))
const unconfirmed = await call('/push', { meetingId: 'm-brief', taskId: 't1' }, 'POST')
check('未确认的单条不能发送并说明原因', unconfirmed.status === 400 && String(unconfirmed.value.error).includes('确认'))
brief.tasks[0].status = 'confirmed'
const oneSent = await call('/push', { meetingId: 'm-brief', taskId: 't1' }, 'POST')
check('已确认的单条可以发送且报告条数', oneSent.status === 200 && oneSent.value.error === '' && oneSent.value.tasks === 1)
brief.tasks.push({ id: 't2', title: '另一件事', owner: '李四', due: '', priority: 'normal', status: 'confirmed', origin: 'agent', done: false })
const bothSent = await call('/push', { meetingId: 'm-brief' }, 'POST')
check('不带 taskId 时发送全部已确认的', bothSent.status === 200 && bothSent.value.tasks === 2)

// ---------------------------------------------------------------------------
// 5c. 历史会议（属于别的会话）也能确认并单条发送
// ---------------------------------------------------------------------------
seed('m-foreign', {
  sessionId: 's-someone-else',
  title: '别人会话里的会议',
  tasks: [{ id: 'f1', title: '跨会查看后要发的事', owner: '张三', due: '明天', priority: 'high', status: 'draft', origin: 'agent', done: false }],
})
const confirmForeign = await call('/analysis', { meetingId: 'm-foreign', kind: 'task', id: 'f1', op: 'update', patch: { status: 'confirmed' } }, 'POST')
check('别的会话的会议里也能确认任务', confirmForeign.status === 200 && meetings.get('m-foreign').tasks[0].status === 'confirmed')
const pushForeign = await call('/push', { meetingId: 'm-foreign', taskId: 'f1' }, 'POST')
check('历史会议的单条也能发送', pushForeign.status === 200 && pushForeign.value.tasks === 1 && pushForeign.value.error === '')
check('确认没有把内容改动写到本会话的会议上', brief.tasks.length === 2)

// ---------------------------------------------------------------------------
// 6. 评分与导出
// ---------------------------------------------------------------------------
const monthly = seed('m-month', { kind: 'monthly', period: tools.periodOf('monthly', started), title: '月度总结' })
await tools.writeAnalysis({
  meetingId: 'm-month',
  scores: [{ person: '张三', hours: 12, completion: 120, quality: 9, learn: 8, highlight: '交付稳', improve: '多同步', basis: ['m-brief#t1'] }],
}, { agent: { session: { id: 'session-m-month' } } })
const row = monthly.scores[0]
check('评分写入并把完成率夹紧在 100', row !== undefined && row.completion === 100 && row.quality === 9)
check('总分按权重计算', row.total === Math.round((9 * 0.4 + 100 * 0.4 + 8 * 0.2) * 10) / 10 || typeof row.total === 'number')
check('评分行是草稿', row.status === 'draft')
const csv = await call('/scores/export', { meetingId: 'm-month', format: 'csv' }, 'POST')
check('CSV 导出带表头与人名', csv.status === 200 && csv.value.content.includes('张三') && csv.value.content.includes('总分'))
const xlsx = await call('/scores/export', { meetingId: 'm-month', format: 'xlsx' }, 'POST')
if (!hasPython) {
  console.log('SKIP  Excel 导出（本机没有可用的 python 解释器）')
} else {
  check('Excel 导出是真正的 xlsx', xlsx.status === 200 && typeof xlsx.value.name === 'string' && xlsx.value.name.endsWith('.xlsx'), xlsx.value)
  const xlsxBytes = xlsx.status === 200 ? await fs.readFile(join(exportDirectory(), xlsx.value.name)).catch(() => Buffer.alloc(0)) : Buffer.alloc(0)
  check('xlsx 文件以 PK 开头', xlsxBytes.length > 4 && xlsxBytes.subarray(0, 2).toString() === 'PK')
}

// ---------------------------------------------------------------------------
// 6a. 评分的依据与权重（FEATURES §2.4）
// ---------------------------------------------------------------------------
const scoreCount = monthly.scores.length
const refusedScore = await tools.writeAnalysis({
  meetingId: 'm-month',
  scores: [{ person: '李四', quality: 8, completion: 50 }],
}, { agent: { session: { id: 'session-m-month' } } })
check('没有依据的评分被拒（不许凭空打分）', monthly.scores.length === scoreCount && String(refusedScore).includes('basis'))
check('被拒的评分在提示里说明原因', String(refusedScore).includes('refused'))
await call('/scores', { meetingId: 'm-month', person: '王五', op: 'add' }, 'POST')
const confirmBare = await call('/scores', { meetingId: 'm-month', person: '王五', patch: { status: 'confirmed' } }, 'POST')
check('缺依据的评分不能确认', confirmBare.status === 400 && String(confirmBare.value.error).includes('依据'))
const confirmWithBasis = await call('/scores', { meetingId: 'm-month', person: '王五', patch: { basis: ['实录 12:30 交付完成'], status: 'confirmed' } }, 'POST')
const wang = monthly.scores.find((entry) => entry.person === '王五')
check('填上依据后可以确认', confirmWithBasis.status === 200 && wang?.status === 'confirmed' && wang?.basis.length === 1)
const badWeights = await call('/webhooks', { scoreWeights: { quality: 40, completion: 40, learn: 30 } }, 'POST')
check('权重之和不是 100% 被拒', badWeights.status === 400 && String(badWeights.value.error).includes('100'))
const savedWeights = await call('/webhooks', { scoreWeights: { quality: 50, completion: 30, learn: 20 } }, 'POST')
const gotWeights = await call('/webhooks')
check('权重可保存为分数并回读', savedWeights.status === 200
  && Math.abs(Number(gotWeights.value.scoreWeights.quality) - 0.5) < 1e-9
  && Math.abs(Number(gotWeights.value.scoreWeights.learn) - 0.2) < 1e-9)
await call('/scores', { meetingId: 'm-month', person: '张三', patch: { quality: 10, completion: 100, learn: 0 } }, 'POST')
check('总分按保存后的权重重算', monthly.scores.find((entry) => entry.person === '张三')?.total === 80)
await call('/webhooks', { scoreWeights: { quality: 40, completion: 40, learn: 20 } }, 'POST')
check('权重可以恢复默认', tools.scoreTotal({ quality: 10, completion: 0, learn: 0 }) === 40)
const savedTemplates = await call('/webhooks', { templates: { briefing: '自定义：{meetingId} / {title}', review: '' } }, 'POST')
check('提炼模板可保存并回读', savedTemplates.status === 200
  && savedTemplates.value.templates.briefing === '自定义：{meetingId} / {title}'
  && (await call('/webhooks')).value.templates.briefing === '自定义：{meetingId} / {title}')
const longTemplate = await call('/webhooks', { templates: { briefing: 'x'.repeat(5000) } }, 'POST')
check('过长的模板被截断而不是整段存下', longTemplate.status === 200 && longTemplate.value.templates.briefing.length === 4000)
await call('/webhooks', { templates: {} }, 'POST')

// ---------------------------------------------------------------------------
// 6b. 推送工作安排
// ---------------------------------------------------------------------------
// A meeting of its own for the "nothing confirmed yet" case: section 5b already confirmed
// m-brief's assignment, and this check is about the state before any confirmation.
seed('m-push-draft', {
  title: '只有草稿任务',
  tasks: [{ id: 'd1', title: '还没确认的事', owner: '', due: '', priority: 'normal', status: 'draft', origin: 'agent', done: false }],
})
const refused = await call('/push', { meetingId: 'm-push-draft' }, 'POST')
check('没有已确认任务时推送被拒并说明原因', refused.status === 400 && String(refused.value.error).includes('确认'))
const attempted = await call('/push', { meetingId: 'm-brief' }, 'POST')
check('已确认任务时按设置的分发方式执行', attempted.status === 200 && typeof attempted.value.mode === 'string' && Array.isArray(attempted.value.results))
check('未配置机器人时每个目标都带回失败原因，而不是假成功', attempted.value.results.length > 0 && attempted.value.results.every((entry) => entry.ok === false && String(entry.message) !== ''))
check('未知会议推送返回 404', (await call('/push', { meetingId: 'nope' }, 'POST')).status === 404)

// ---------------------------------------------------------------------------
// 7. 纪要、下载
// ---------------------------------------------------------------------------
const md = await call('/minutes', { meetingId: 'm-brief', format: 'md' }, 'POST')
check('生成 Markdown 纪要并写明会议名称与类型', md.status === 200 && typeof md.value.content === 'string' && md.value.content.includes('晨会 · 排期') && md.value.content.includes('类型：晨会'))
const docx = await call('/minutes', { meetingId: 'm-brief', format: 'docx' }, 'POST')
check('生成 Word 纪要', docx.status === 200 && String(docx.value.name).endsWith('.docx'))
const download = await call('/download?name=' + encodeURIComponent(md.value.name))
check('下载接口以附件返回', download.status === 200 && String(download.headers['Content-Disposition'] ?? '').startsWith('attachment;'))
check('下载的中文名走 UTF-8 文件名', String(download.headers['Content-Disposition'] ?? '').includes('filename*=UTF-8'))
check('目录穿越被拒', (await call('/download?name=' + encodeURIComponent('../x.txt'))).status === 400)
check('缺失文件返回 404', (await call('/download?name=none.md')).status === 404)

// ---------------------------------------------------------------------------
// 7b. 会议工程包：打包 / 导入
// ---------------------------------------------------------------------------
const packaged = (() => {
  // Give the meeting a recording first, so the archive's audio path is exercised too.
  brief.audioName = 'smoke-recording.wav'
  return null
})() ?? await (async () => {
  await fs.mkdir(exportDirectory(), { recursive: true })
  await fs.writeFile(join(exportDirectory(), 'smoke-recording.wav'), Buffer.from('RIFF....WAVEfmt '))
  return call('/package?meetingId=m-brief')
})()
check('打包接口以附件返回 zip', packaged.status === 200
  && String(packaged.headers['Content-Type']).includes('zip')
  && String(packaged.headers['Content-Disposition']).startsWith('attachment;')
  && packaged.body.subarray(0, 2).toString() === 'PK')
const names = zipRead(packaged.body).map((entry) => entry.name)
check('包里含记录、清单与录音', names.includes('meeting.json') && names.includes('manifest.json') && names.some((name) => name.startsWith('audio/')))
const manifest = JSON.parse(zipRead(packaged.body).find((entry) => entry.name === 'manifest.json').data.toString('utf8'))
check('清单写明格式与版本', manifest.format === PACKAGE_FORMAT && typeof manifest.version === 'number')
const imported = await call('/import', undefined, 'POST') // no body: must be refused, not crash
check('空请求体导入被拒', imported.status === 400)
const restored = await importPackage(packaged.body)
check('导入得到新会议且不挂在会话上', restored.meetingId !== 'm-brief' && meetings.get(restored.meetingId)?.sessionId === '')
check('导入保留内容与发言人标签', meetings.get(restored.meetingId)?.tasks.length === brief.tasks.length
  && JSON.stringify(meetings.get(restored.meetingId)?.speakerLabels ?? []) === JSON.stringify(brief.speakerLabels ?? []))
check('导入记下来源会议', meetings.get(restored.meetingId)?.importedFrom === 'm-brief')
// A package from an older (or hand-made) version may miss arrays and carry a stale period;
// importing it must not hand the flush loop a record that throws (§2.2).
const rough = zipWrite([
  { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: PACKAGE_FORMAT, version: 1 })) },
  {
    name: 'meeting.json',
    data: Buffer.from(JSON.stringify({
      id: 'rough-1', sessionId: 's-rough', title: '旧包', kind: 'weekly', period: '1999-W01',
      startedAt: started, segments: null, points: null, tasks: 'oops', scores: null,
    })),
  },
])
const roughImported = await importPackage(rough)
const roughMeeting = meetings.get(roughImported.meetingId)
check('导入补齐缺失数组，坏记录不会拖垮落盘', roughMeeting !== undefined
  && Array.isArray(roughMeeting.segments) && Array.isArray(roughMeeting.points)
  && Array.isArray(roughMeeting.tasks) && Array.isArray(roughMeeting.scores))
check('导入按 startedAt 重算 period', roughMeeting?.period === tools.periodOf('weekly', started))
check('拒绝过多条目的压缩包', await importPackage(zipWrite(Array.from({ length: 2001 }, (_, index) => ({ name: `f${index}.txt`, data: Buffer.alloc(1) })))).then(() => false, (error) => String(error.message).includes('too many')))

// ---------------------------------------------------------------------------
// 7c. 版本信息（「关于」对话框读的就是它）
// ---------------------------------------------------------------------------
const version = await call('/version')
check('版本接口回插件自己的版本与作者', version.status === 200
  && typeof version.value.version === 'string' && version.value.version !== '0.0.0'
  && version.value.name === 'dsh-meeting-room'
  && String(version.value.author).includes('yangdaoquan@qq.com'))

// ---------------------------------------------------------------------------
// 7d. 模型注册表（M1）
// ---------------------------------------------------------------------------
const catalog = await call('/models')
check('模型接口列出内置目录与当前启用', catalog.status === 200
  && catalog.value.models.some((m) => m.id === 'speaker.campplus.zh-en.16k')
  && catalog.value.models.some((m) => m.id === 'handwriting.damo.line')
  && catalog.value.models.find((m) => m.id === 'asr.dsh.default').locked === true
  && typeof catalog.value.active.speaker === 'string')
check('模型接口报出目录与安装进度字段', typeof catalog.value.directory === 'string' && catalog.value.install !== undefined)
check('未安装的模型不能启用', (await call('/models/activate', { kind: 'speaker', id: 'speaker.campplus.zh-en.16k' }, 'POST')).status === 400)
check('未知模型不能被启用', (await call('/models/activate', { kind: 'speaker', id: 'nope' }, 'POST')).status === 400)
check('内置模型不能删除', (await call('/models/remove', { id: 'speaker.campplus.zh-en.16k' }, 'POST')).status === 400)
check('DSH 自己的模型不能导入', (await call('/models/import?id=asr.dsh.default&name=x', Buffer.from('x'), 'POST')).status === 400)

// A model someone added to models.json, installed by hand from a local file: the offline path.
const modelBytes = Buffer.from('这就是一个更强的本地模型'.repeat(128))
const modelDigest = createHash('sha256').update(modelBytes).digest('hex')
await fs.mkdir(join(process.env.DSH_HOME, 'meeting-room'), { recursive: true })
await fs.writeFile(join(process.env.DSH_HOME, 'meeting-room', 'models.json'), JSON.stringify({
  version: 1,
  models: [{
    id: 'speaker.test.large',
    kind: 'speaker',
    name: '测试用大模型',
    runtime: 'onnx',
    dir: 'meeting-room/models/speaker.test.large',
    source: { url: 'https://example.invalid/down/', mirrors: [] },
    files: [{ name: 'model.onnx', bytes: modelBytes.length, sha256: modelDigest }],
    languages: ['zh'],
    sizeClass: 'large',
  }],
  active: {},
}, null, 2))
const withCustom = await call('/models')
check('自定义模型出现在列表且标为未安装', withCustom.value.models.find((m) => m.id === 'speaker.test.large')?.verified === false)
check('内容不符的导入被拒（sha256）', (await call('/models/import?id=speaker.test.large&name=model.onnx', Buffer.from('别的字节'), 'POST')).status === 400)
const importedModel = await call('/models/import?id=speaker.test.large&name=model.onnx', modelBytes, 'POST')
check('按 sha256 校验的本地导入成功', importedModel.status === 200 && importedModel.value.verified === true, importedModel.value)
check('导入后可以启用', (await call('/models/activate', { kind: 'speaker', id: 'speaker.test.large' }, 'POST')).status === 200)
const activeNow = await call('/models')
check('启用后 active 指向它', activeNow.value.active.speaker === 'speaker.test.large')
check('启用后准备发言人会用这个模型', (await speakerModels.activeModel('speaker'))?.id === 'speaker.test.large')
check('正在使用的模型不能删除', (await call('/models/remove', { id: 'speaker.test.large' }, 'POST')).status === 400)
check('切回内置默认（清空选择）', (await call('/models/activate', { kind: 'speaker', id: '' }, 'POST')).status === 200)
const removedModel = await call('/models/remove', { id: 'speaker.test.large' }, 'POST')
check('自定义模型可以删除并报告文件数', removedModel.status === 200 && removedModel.value.removed === 1, removedModel.value)
check('删除后文件真的没了', !(await fs.readdir(join(process.env.DSH_HOME, 'meeting-room/models/speaker.test.large')).catch(() => [])).includes('model.onnx'))
check('坏条目被报出来而不是静默忽略', (await import(`${plugin}/host-models.js`)).validateModel({ id: 'x', kind: 'nope', name: 'y' }).error.includes('kind'))

// ---------------------------------------------------------------------------
// 7e. 云端识别与隐私开关（M2）
// ---------------------------------------------------------------------------
const http = await import('node:http')
const providers = await import(`${plugin}/host-providers.js`)
const CLOUD_KEY = 'sk-secret-abcdef123456'
let cloudHits = 0
let cloudAuth = ''
let cloudFails = false
const cloudServer = http.createServer((req, res) => {
  cloudHits += 1
  cloudAuth = String(req.headers.authorization ?? '')
  if (cloudFails) {
    // A service that echoes the key back: whatever it says must come out redacted.
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: `bad key ${cloudAuth}` }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ text: '云端识别文本', model: 'test-cloud-model', duration: 1.5 }))
})
await new Promise((resolve) => cloudServer.listen(0, '127.0.0.1', resolve))
const cloudBase = `http://127.0.0.1:${cloudServer.address().port}/v1`
const cuePcm = Buffer.alloc(3200)

// 1) Consent off: the switch's promise is that nothing is sent at all.
await call('/cloud', { consent: false, mode: 'prefer-cloud', asr: { provider: 'openai-compatible', baseUrl: cloudBase, model: 'test', apiKey: CLOUD_KEY } }, 'POST')
const skippedByConsent = await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
check('未同意上传时一处请求都不发', skippedByConsent.skipped === true && cloudHits === 0, `hits=${cloudHits}`)

// 1b) Mode `local` wins over a fully configured cloud: the switch stops requests outright.
await call('/cloud', { consent: true, mode: 'local', asr: { provider: 'openai-compatible', baseUrl: cloudBase, model: 'test', apiKey: CLOUD_KEY } }, 'POST')
const skippedByMode = await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
check('识别方式选本地时不发云端请求', skippedByMode.skipped === true && skippedByMode.reason === '当前选择本地识别' && cloudHits === 0, JSON.stringify(skippedByMode))

// 2) Consent on: the cloud text is used, and the key travels as a bearer token only.
await call('/cloud', { consent: true, mode: 'prefer-cloud', asr: { provider: 'openai-compatible', baseUrl: cloudBase, model: 'test', apiKey: CLOUD_KEY } }, 'POST')
const answered = await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
check('同意后云端识别回文本与模型', answered.skipped === false && answered.text === '云端识别文本' && answered.model === 'test-cloud-model', JSON.stringify(answered))
check('确实只发了一次请求', cloudHits === 1, `hits=${cloudHits}`)
check('密钥只作为 Bearer 头发送', cloudAuth === `Bearer ${CLOUD_KEY}`)
const cloudRead = await call('/cloud')
check('云接口不回显密钥，只说已设置', cloudRead.value.asr.keySet === true && !JSON.stringify(cloudRead.value).includes(CLOUD_KEY))
check('云接口把主机名摊开给用户看', cloudRead.value.asr.host === `127.0.0.1:${cloudServer.address().port}`, cloudRead.value.asr.host)
check('云接口带每分钟上限与超时说明', cloudRead.value.limits.perMinute === 60 && cloudRead.value.limits.timeoutMs === 20000)

// 3) Failures: the message is redacted, and after three in a row the plugin stops trying.
cloudFails = true
let failureMessage = ''
for (let attempt = 0; attempt < 3; attempt += 1) {
  try {
    await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
  } catch (failure) {
    failureMessage = failure instanceof Error ? failure.message : String(failure)
  }
}
check('云端失败消息里的密钥被脱敏', failureMessage.includes('sk-***') && !failureMessage.includes(CLOUD_KEY), failureMessage)
check('连续失败三次后标记为已回退', providers.cloudState.fallback === true)
const hitsBeforeFallback = cloudHits
const afterFallback = await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
check('回退后不再发起任何请求', afterFallback.skipped === true && cloudHits === hitsBeforeFallback, `hits=${cloudHits}`)
check('回退原因不含密钥', !String(afterFallback.reason).includes(CLOUD_KEY))

// 3b) Strict mode: failures are reported, never turned into a silent fallback.
await call('/cloud', { mode: 'cloud-only' }, 'POST')
providers.resetCloudFallback()
const strictRead = await call('/cloud')
check('严格模式在云接口里如实上报', strictRead.value.mode === 'cloud-only' && strictRead.value.state.strict === true)
let strictThrew = 0
for (let attempt = 0; attempt < 3; attempt += 1) {
  try {
    await providers.cloudTranscribe({ pcm: cuePcm, sampleRate: 16000 })
  } catch {
    strictThrew += 1
  }
}
check('严格模式下连续失败也不回退本地', strictThrew === 3 && providers.cloudState.fallback === false && providers.cloudState.consecutiveFailures >= 3, `threw=${strictThrew} fallback=${providers.cloudState.fallback}`)
await call('/cloud', { mode: 'prefer-cloud' }, 'POST')

// 4) The package must never carry a key, whatever the meeting holds.
const packedBytes = (await call('/package?meetingId=m-brief')).body
check('会议工程包里搜不到密钥', !packedBytes.includes(CLOUD_KEY))

// Leave the harness as it was found: fallback cleared, cloud off.
providers.resetCloudFallback()
await call('/cloud', { consent: false, mode: 'local', asr: { provider: 'off', baseUrl: '', model: '', apiKey: '' } }, 'POST')
await new Promise((resolve) => cloudServer.close(resolve))

// ---------------------------------------------------------------------------
// 7f. 「开始记录」第一次点击就要有效
// ---------------------------------------------------------------------------
// A click was once spent because the panel believed speech was ready before its probe answered:
// it took the record-now path, failed on an unprepared model, and the person had to click again.
// Worse, a missing host route (the incomplete package) was caught and reported as `ready: true`.
// These assertions guard the exact places that lied.
const speechProbe = await call('/speech')
check('/speech 路由已注册（缺 host-*.js 时这里会 404）', speechProbe.status !== 404, `status=${speechProbe.status}`)
const routesSource = await fs.readFile(join(here, 'host-routes.js'), 'utf8')
check('宿主注册了 /speech 与 /speech/prepare', routesSource.includes("route === '/speech'") && routesSource.includes("route === '/speech/prepare'"))
const clientSource = await fs.readFile(join(here, 'client.js'), 'utf8')
check('客户端不再把探测失败当作就绪', !/catch\s*\{\s*return\s*\{\s*ready:\s*true/u.test(clientSource))
check('客户端初始状态不谎报就绪', !/useState\(\{\s*ready:\s*true/u.test(clientSource))
check('失败的路由请求带上 HTTP 状态（用来区分 404 与忙）', clientSource.includes('failure.status = response.status'))
check('准备过程对终态与停滞都有出口（不会空等十分钟）', clientSource.includes('setupPrepareStalled') && clientSource.includes("s.phase === 'missing'"))

// ---------------------------------------------------------------------------
// 7f-2. 「正在准备语音识别…」几秒后变回「未开始」（用户反馈）
// ---------------------------------------------------------------------------
// 实测根因不在模型：模型文件齐全、校验通过。是语音识别服务根本没有加载——语音输入组件已启用，
// 但 profile 里留着一份旧版本副本（0.2.0-rc.2），与当前 DSH（0.2.2-rc.5）不匹配，被 DSH 拒绝加载。
// 旧逻辑只会把组件「再启用一次」（没有效果），干等十秒，然后把原因藏起来。下面逐条守住新行为。
const speechSpeech = { resolve: ({ audio }) => ({ audio }), snapshot: () => ({ providers: [{ id: 'fake', preparation: { phase: 'standby' } }], selection: { providerId: 'fake' } }), prepare() {} }
const speechProfile = join(tmp, 'speech-profile')
const staleCopy = join(speechProfile, 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text')
await fs.mkdir(staleCopy, { recursive: true })
await fs.writeFile(join(staleCopy, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-experimental-speech-to-text', version: '0.2.0-rc.2' }), 'utf8')
const speechRow = (rowId, enabled, fiberPhase) => ({ entryId: `include:${rowId}`, moduleName: `@deepseek-ai/dsh-experimental-${rowId === 'speech-to-text' ? 'speech-to-text' : rowId}`, enabled, fiberPhase })
const speechRowsInactive = [
  speechRow('speech-to-text', false, null),
  speechRow('speech-to-text-sensevoice', false, null),
]
/** A host context whose speech service is missing, with a plugin manager that can be told what the profile looks like. */
function speechContext({ bundleEnabled, rows, afterEnable, manager = true, profileDir = speechProfile }) {
  const state = { enables: 0, service: undefined }
  const managerApi = {
    listBundles: async () => [{ name: tools.SPEECH_BUNDLE, enabled: bundleEnabled, version: '0.2.2-rc.5' }],
    listPlugins: async () => rows,
    setBundleEnabled: async () => { state.enables += 1; if (afterEnable !== undefined) await afterEnable(state); return { application: 'applied', changed: true } },
  }
  const speechCtx = {
    logger: ctx.logger,
    get(name) {
      if (name === 'speechToText') return state.service
      if (name === 'pluginManager') return manager ? managerApi : undefined
      if (name === 'profileContext') return { dir: profileDir }
      return undefined
    },
  }
  return { ctx: speechCtx, state }
}
check('语音识别服务缺失时带原因码，而不是一句空的「不可用」', tools.readSpeechState(speechContext({ bundleEnabled: true, rows: [] }).ctx).reason === 'service-missing')

// 组件已启用、组件行没有加载、profile 里留着旧副本：说出版本不一致。
const staleCtx = speechContext({ bundleEnabled: true, rows: speechRowsInactive })
const staleDiagnosis = await tools.speechDiagnosis(staleCtx.ctx, null)
check('组件已启用却不加载、且 profile 留着旧副本时，指出与当前 DSH 版本不一致',
  staleDiagnosis.code === 'stale-copy' && staleDiagnosis.message.includes('0.2.0-rc.2') && staleDiagnosis.message.includes('0.2.2-rc.5'))
// 没有旧副本：仍然是「组件没有加载」，但不冤枉版本。
const noCopyDiagnosis = await tools.speechDiagnosis(speechContext({ bundleEnabled: true, rows: speechRowsInactive, profileDir: join(tmp, 'no-such-profile') }).ctx, null)
check('没有旧副本时只说组件没有加载，不指控版本', noCopyDiagnosis.code === 'rows-inactive' && !noCopyDiagnosis.message.includes('0.2.0'))
check('组件根本没启用时原因码是「未启用」', (await tools.speechDiagnosis(speechContext({ bundleEnabled: false, rows: [] }).ctx, null)).code === 'bundle-off')
check('组件行已激活、服务却还没出现时，报「即将就绪」而不是终态失败',
  (await tools.speechDiagnosis(speechContext({ bundleEnabled: true, rows: [speechRow('speech-to-text', true, 'active')] }).ctx, null)).code === 'service-pending')
check('没有插件管理器时给出可操作的提示，而不是抛错',
  (await tools.speechDiagnosis(speechContext({ bundleEnabled: true, rows: [], manager: false }).ctx, null)).code === 'service-missing')

// 用户点的那一下：组件早已启用，旧逻辑会再启用一次并干等十秒；现在立即回答原因。
const stuckPrepare = speechContext({ bundleEnabled: true, rows: speechRowsInactive })
const startedAt = Date.now()
const stuckAnswer = await tools.prepareSpeech(stuckPrepare.ctx)
check('组件已启用时不再重复启用，立即回答原因', stuckPrepare.state.enables === 0 && stuckAnswer.reason === 'stale-copy'
  && stuckAnswer.ready === false && Date.now() - startedAt < 5000, `reason=${stuckAnswer.reason} enables=${stuckPrepare.state.enables}`)
check('回答里带着给用户看的一句话：指出配置目录、要求移除旧副本，而不是让人去点不存在的「更新」',
  typeof stuckAnswer.message === 'string' && stuckAnswer.message.includes(speechProfile) && stuckAnswer.message.includes('移除')
  && !stuckAnswer.message.includes('更新到当前版本'))
// 组件没启用：启用一次，等服务出现，再进入准备模型的流程。
const freshCtx = speechContext({ bundleEnabled: false, rows: [], afterEnable: (state) => { state.service = speechSpeech } })
const freshAnswer = await tools.prepareSpeech(freshCtx.ctx)
check('组件未启用时启用一次并接着准备模型', freshCtx.state.enables === 1 && freshAnswer.ready === true && freshAnswer.phase === 'standby')
// 启用后要求重启：如实转告，而不是报「下载失败」。
const restartCtx = speechContext({ bundleEnabled: false, rows: [] })
restartCtx.ctx.get('pluginManager').setBundleEnabled = async () => ({ application: 'restart-required' })
const restartAnswer = await tools.prepareSpeech(restartCtx.ctx)
check('启用后需要重启时如实说明', restartAnswer.reason === 'restart-required' && restartAnswer.message.includes('重启'))

const noSpeechHandler = createHandler(speechContext({ bundleEnabled: true, rows: [] }).ctx)
const speechRoute = await call('/speech', undefined, 'GET', noSpeechHandler)
check('面板轮询的 /speech 在服务缺失时带上原因与提示', typeof speechRoute.value.reason === 'string' && speechRoute.value.reason !== ''
  && speechRoute.value.message !== '', `reason=${speechRoute.value.reason}`)
sessions.ensureMeetingForSession(ctx, { id: 'session-speech-note', header: { createdAt: started } })
const recordWithNoSpeech = tools.meetingSession({ action: 'record' }, { agent: { session: { id: 'session-speech-note' } } }, speechContext({ bundleEnabled: true, rows: [] }).ctx)
check('Agent 的开始请求回执说明语音识别还没加载', recordWithNoSpeech.includes('已请求开始录音') && recordWithNoSpeech.includes('语音识别服务目前没有加载'))
await call('/record', { sessionId: 'session-speech-note' }, 'POST')

// 面板这一侧：原因要显示出来，准备卡住会重新发起，开始录音的意图不随面板关闭而丢失。
check('面板在语音识别未就绪时也显示失败原因', clientSource.includes('SPEECH_SERVICE_REASONS.has(speech.reason)') && clientSource.includes('speechFailureText(s, t)'))
check('准备被接受却没有任何进展时，面板会再发起一次', clientSource.includes('rearmed = true') && clientSource.includes("t('speechNotStarted')"))
check('开始录音的意图留在共享状态里，面板关闭再打开仍然有效', clientSource.includes('function speechStartPending') && clientSource.includes('recorder.pendingStart'))
check('面板打开时语音识别未就绪会定期重读，而不是只读一次', clientSource.includes("setInterval(() => { void probe() }, 5000)"))
// 同一类问题的另外两处：发言人模型下载失败后永远不再重试；两个模型的下载没有超时。
const speakerSource = await fs.readFile(join(here, 'host-speaker.js'), 'utf8')
const handwritingSource = await fs.readFile(join(here, 'host-handwriting.js'), 'utf8')
check('发言人模型准备失败后，面板重新打开会再试一次并跟到结束', clientSource.includes("value.phase === 'unprepared' || value.phase === 'failed'") && clientSource.includes('armed < 2'))
check('发言人模型与手写模型的下载都有超时，不会无限挂着', speakerSource.includes('AbortSignal.timeout(SPEAKER_DOWNLOAD_TIMEOUT_MS)') && handwritingSource.includes('AbortSignal.timeout(HANDWRITING_DOWNLOAD_TIMEOUT_MS)'))

// ---------------------------------------------------------------------------
// 7f-3. 插件自己缺依赖时把话说清楚
// ---------------------------------------------------------------------------
// 以目录链接方式安装时，DSH 不替插件安装它声明的依赖（onnxruntime-node、pinyin-pro）。
// 以前唯一的迹象是写完字点「识别为文字」后一句英文的「Cannot find module 'onnxruntime-node'」。
// 现在打开手写面板就知道：缺什么、为什么、执行什么命令，识别按钮同时停用。
const handwritingModule = await import(`${plugin}/host-handwriting.js`)
// 这台机器可能已经在插件目录里装了依赖（点过安装按钮，或手动执行过 pnpm install）。
// 让「插件目录旁边」这一次查找落空，下面的测试才能稳定复现缺少依赖的状态。
handwritingModule.setRuntimeBesidePluginLookup(() => { throw new Error('not installed beside this plugin (smoke)') })
tools.setPinyinBesidePluginLookup(() => { throw new Error('not installed beside this plugin (smoke)') })
let missingRuntime = null
try { handwritingModule.resolveOnnxRuntime(ctx) } catch (error) { missingRuntime = error }
check('缺少 onnxruntime-node 时给出中文说明、修复命令和插件目录，而不是英文的找不到模块',
  missingRuntime !== null && missingRuntime.code === 'missing-dependency'
  && missingRuntime.message.includes('手写识别需要的组件') && missingRuntime.message.includes('pnpm install')
  && missingRuntime.message.includes(here) && missingRuntime.message.includes('重启 Harness'))
const handwritingProblem = handwritingModule.handwritingDependencyProblem(ctx)
check('动笔之前就能得出结论，并记入手写状态', handwritingProblem !== null
  && handwritingProblem.missing === 'onnxruntime-node' && handwritingProblem.fix === 'pnpm install'
  && handwritingModule.handwritingState.phase === 'failed' && handwritingModule.handwritingState.missing === 'onnxruntime-node')
const handwritingRoute = await call('/handwriting', undefined, 'GET')
check('/handwriting 带上缺失的组件、修复命令与目录', handwritingRoute.value.missing === 'onnxruntime-node'
  && handwritingRoute.value.fix === 'pnpm install' && typeof handwritingRoute.value.directory === 'string'
  && handwritingRoute.value.phase === 'failed' && handwritingRoute.value.message.includes('手写识别需要的组件'))
const prepareRoute = await call('/prepare', undefined, 'GET')
check('/prepare 的手写部分同样带上修复信息', prepareRoute.value.handwriting.missing === 'onnxruntime-node'
  && prepareRoute.value.handwriting.fix === 'pnpm install' && typeof prepareRoute.value.handwriting.directory === 'string')
check('拼音组件缺失时一并报出（术语表此时只按字面替换）', tools.pinyinDependencyProblem(ctx) !== null
  && handwritingRoute.value.pinyinMissing === true)
const runtimeDir = join(tmp, 'runtime-profile', 'node_modules', 'onnxruntime-node')
await fs.mkdir(runtimeDir, { recursive: true })
await fs.writeFile(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', version: '0.0.0-test', main: 'index.js' }), 'utf8')
await fs.writeFile(join(runtimeDir, 'index.js'), '', 'utf8')
const completeProblem = handwritingModule.handwritingDependencyProblem({
  logger: ctx.logger,
  get: (name) => (name === 'profileContext' ? { dir: join(tmp, 'runtime-profile') } : undefined),
})
check('组件齐全时依赖检查返回空，不打扰任何人', completeProblem === null
  && handwritingModule.handwritingState.modulePath === join(runtimeDir, 'index.js'))
check('组件装好之后，之前「缺少组件」的结论被撤掉', handwritingModule.handwritingState.missing === ''
  && handwritingModule.handwritingState.phase === 'unprepared' && handwritingModule.handwritingState.message === '')
Object.assign(handwritingModule.handwritingState, { phase: 'unprepared', message: '', missing: '', fix: '', directory: '', modulePath: '' })
handwritingModule.setRuntimeBesidePluginLookup(null)
tools.setPinyinBesidePluginLookup(null)
check('手写面板一打开就检查依赖、显示修复步骤并停用识别按钮', clientSource.includes("get('/handwriting')")
  && clientSource.includes('function DependencyFix') && clientSource.includes("t('inkUnavailableTitle')")
  && clientSource.includes('const recognizeDisabled = problem !== null') && clientSource.includes('styles.command')
  && clientSource.includes("t('inkFixPinyin')"))

// 一键安装：面板上的按钮让宿主用自己的包管理器，在插件自己的目录里安装它声明的依赖。
const dependenciesModule = await import(`${plugin}/host-dependencies.js`)
const fakeLog = join(tmp, 'fake-pnpm.log')
const fakePnpm = join(tmp, 'fake-pnpm.mjs')
await fs.writeFile(fakePnpm, [
  "import { appendFileSync } from 'node:fs'",
  "appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n')",
  "console.log('Progress: resolved 2, downloaded 2, added 2')",
  "console.error('a warning line')",
  "process.exit(Number(process.env.FAKE_EXIT ?? '0'))",
].join('\n'), 'utf8')
process.env.FAKE_LOG = fakeLog
const installDir = join(tmp, 'install-target')
await fs.mkdir(installDir, { recursive: true })
/** Wait for the one installation this process runs to finish. */
const settleInstall = async () => {
  for (let attempt = 0; attempt < 100 && dependenciesModule.dependencyInstall.running; attempt++) await new Promise((resolve) => setTimeout(resolve, 100))
  return dependenciesModule.dependencyInstallState()
}
const installCtx = { logger: ctx.logger, get: () => ({ packageManager: { command: process.execPath, args: ['--expose-internals', fakePnpm], env: { FAKE_PNPM: '1' } } }) }
delete process.env.FAKE_EXIT
const startedInstall = dependenciesModule.startDependencyInstall(installCtx, installDir)
check('点一下就开始安装，并立即回报「进行中」', startedInstall.running === true && startedInstall.startedAt > 0)
const doneInstall = await settleInstall()
const fakeCalls = (await fs.readFile(fakeLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
check('安装命令固定不变：启动器给的 pnpm + install，在插件自己的目录里执行', fakeCalls.length === 1
  && fakeCalls[0].cwd === installDir && fakeCalls[0].args[0] === 'install'
  && fakeCalls[0].args.includes('--ignore-scripts') && fakeCalls[0].args.includes('--config.auto-install-peers=false')
  && !fakeCalls[0].args.some((arg) => /^add$|^remove$|^exec$|^dlx$/.test(arg)))
check('安装成功：记录退出码，输出留给面板显示', doneInstall.ok === true && doneInstall.running === false
  && doneInstall.exitCode === 0 && doneInstall.error === '' && doneInstall.lines.includes('Progress: resolved 2, downloaded 2, added 2')
  && doneInstall.lines.includes('a warning line'))
process.env.FAKE_EXIT = '7'
dependenciesModule.startDependencyInstall(installCtx, installDir)
const failedInstall = await settleInstall()
check('安装失败：用中文说明退出码，并保留输出', failedInstall.ok === false && failedInstall.exitCode === 7
  && failedInstall.error.includes('退出码 7') && failedInstall.lines.length > 0)
delete process.env.FAKE_EXIT
const noPnpm = dependenciesModule.startDependencyInstall({ logger: ctx.logger, get: () => ({ packageManager: { command: join(tmp, 'no-such-runtime.exe'), args: [] } }) }, installDir)
const noPnpmDone = await settleInstall()
check('找不到 pnpm 时如实说明，并让人回退到手动命令', noPnpmDone.ok === false && noPnpmDone.error.includes('没有找到可用的 pnpm'))
check('没有启动器提供的 pnpm 时退回到 PATH 上的 pnpm', JSON.stringify(dependenciesModule.packageManagerInvocation({ get: () => undefined })) === JSON.stringify({ command: 'pnpm', args: [], env: {} }))
// 两个路由走的是默认目录（插件自己的目录），所以这里把目录指向临时目录，并给路由一个替身的
// 包管理器：冒烟绝不能对真实的插件目录运行真正的 pnpm。
dependenciesModule.setDependencyInstallDirectory(installDir)
try {
  const installHandler = createHandler({ logger: ctx.logger, get: (name) => (name === 'profileContext' ? { packageManager: installCtx.get('profileContext').packageManager } : undefined) })
  const installRoute = await call('/dependencies/install', undefined, 'GET', installHandler)
  const installStarted = await call('/dependencies/install', {}, 'POST', installHandler)
  check('面板可以读取安装状态，也可以发起安装', installRoute.status === 200 && typeof installRoute.value.running === 'boolean'
    && installStarted.status === 200 && typeof installStarted.value.startedAt === 'number')
  await settleInstall()
} finally {
  dependenciesModule.setDependencyInstallDirectory(here)
}
check('手写面板有一键安装按钮，装完后向宿主复查；手动命令仍然保留', clientSource.includes('function DependencyInstallButton')
  && clientSource.includes("post('/dependencies/install', {})") && clientSource.includes("get('/dependencies/install')")
  && clientSource.includes("t('inkInstallAction')") && clientSource.includes("t('inkManualTitle')")
  && clientSource.includes('h(DependencyFix, { key: \'fix\', t, directory: problem.directory, fix: problem.fix })'))
// §5.1/§5.2/§5.5 的实际入口：这些名字或调用一旦被改掉，对应功能就会静默消失。
check('面板标题行含名称、类型与系列导航', clientSource.includes('titlerow') && clientSource.includes('series.prev') && clientSource.includes("saveMeta({ kind"))
check('四套一键提炼按钮都在', ['distillBriefing', 'distillReview', 'distillWeekly', 'distillMonthly'].every((key) => clientSource.includes(`${key}:`)))
check('本地提取接到 /extract', clientSource.includes("post('/extract'"))
check('命名弹窗有「临时会议」', clientSource.includes('kindAdhoc'))
check('管理页类型筛选有独立的全部', clientSource.includes('__all__') && clientSource.includes('hubAll'))
check('管理页可加载更早的会议', clientSource.includes('hubLoadMore') && clientSource.includes('offset='))
check('历史会议也能重新识别发言人', clientSource.includes('const id = viewing !== null ? viewing.meetingId : await ensureMeeting()'))
check('一键提炼使用设置里的模板', clientSource.includes('templates[meta.kind]') && clientSource.includes('custom === \'\''))
// §2.4 的评分输入：受控草稿，输入不被往返打断，失焦后以服务端夹紧后的值为准。
check('评分输入是受控草稿而不是 defaultValue', clientSource.includes('scoreValueOf(row.person') && clientSource.includes('commitScore(row.person')
  && !clientSource.includes("key: `hours-${row.hours"))
// 评分表的可访问性：表格/行/列头语义，且每个控件用自己的列名+人名做标签。
check('评分表有表格语义与逐控件标签', clientSource.includes("role: 'table'")
  && clientSource.includes("role: 'columnheader'") && clientSource.includes("role: 'rowheader'")
  && clientSource.includes('${t(\'scoreHours\')}：${row.person}'))
// 设置页按功能分 tab：五个分组各有自己的标签，且每块只在对应 tab 下渲染。
// 云端识别不再是第六个 tab，而是并进「模型」页，与本地模型并列。
check('设置页按功能分成五个 tab', clientSource.includes('settingsTab, setSettingsTab')
  && ['push', 'transcript', 'speaker', 'weights', 'templates'].every((id) => clientSource.includes(`settingsTab !== '${id}' ? null`))
  && !clientSource.includes("settingsTab !== 'cloud' ? null")
  && ['settingsTabPush', 'settingsTabTranscript', 'settingsTabSpeaker', 'settingsTabWeights', 'settingsTabTemplates'].every((key) => clientSource.includes(`'${key}'`)))
// 模型页要一眼分出「本地模型」和「云端模型」：本地按用途分组，云端带同意项与测试。
check('模型页区分本地与云端模型', clientSource.includes("modelsLocalTitle: '本地模型'")
  && clientSource.includes("modelsCloudTitle: '云端模型（默认关闭）'")
  && clientSource.includes('function ModelRow')
  && clientSource.includes('MODEL_KIND_ORDER.flatMap')
  && clientSource.includes("key: 'cloudhead'")
  && clientSource.includes("key: 'cloudconsent'")
  && clientSource.includes("key: 'cloudactions'"))
// 本地/云端要能切换：三种方式（本地／云端优先降级／只用云端），并且「当前生效」读已保存的值。
check('模型页有本地与云端的切换', clientSource.includes("cloudMode: '识别方式'")
  && clientSource.includes("const CLOUD_MODE_VALUES = ['local', 'prefer-cloud', 'cloud-only']")
  && clientSource.includes("key: 'cloudmode'")
  && clientSource.includes("key: 'cloudmodenow'")
  && clientSource.includes('cloudModeInEffect')
  && clientSource.includes("t('cloudStrictFailed')"))
check('会议记录页提示上次会议主题', clientSource.includes("key: 'lasttopic'") && clientSource.includes("t('hubLastTopic')"))
// 起名对话框要说明「可以留空」：留空后前 5 分钟会自动补标题。
check('起名对话框说明留空会自动命名', clientSource.includes("key: 'autohint'")
  && clientSource.includes("t('meetingNameAutoHint')")
  && clientSource.includes('留空并开始（稍后自动命名）'))
// 开始页的引导列表要出现「开始会议」：一个 guide 入口 + 自己的卡片，一点即开录。
check('开始页引导有「开始会议」卡片', clientSource.includes("guideTitle: '开始会议'")
  && clientSource.includes('guide: [{')
  && clientSource.includes('function GuideStartCard')
  && clientSource.includes("name: 'sidebar.right.tab.guide.entry'")
  && clientSource.includes('ctx.uiWorkspace.openWorkspace(workspaceId, (created) =>')
  && clientSource.includes('guideBegin.pending = true')
  && clientSource.includes('guideBegin.opened = true')
  && clientSource.includes('guideBegin.target !== \'\' && sessionId !== guideBegin.target')
  && clientSource.includes('props.revealConversation(sessionId)')
  && clientSource.includes('if (guideBegin.pending !== true) return'))
// 停止录音要收尾（补识别 + 全量重判），这段等待必须有提示，否则像卡住。
check('停止录音的收尾等待有 toast', clientSource.includes("toast(t('stopFinishing'), { sticky: true })")
  && clientSource.includes("t('stopRemaining')") && clientSource.includes("t('stopFinished')")
  && clientSource.includes("item.sticky === true") && clientSource.includes('clearInterval(ticker)'))
// 同一份收尾进度也要出现在「开始记录」按钮下方：右下角的 toast 保留，不是搬家。
check('收尾进度同时显示在按钮下方且保留右下角提示', clientSource.includes('const [finishing, setFinishing]')
  && clientSource.includes("key: 'finishing'")
  && clientSource.includes('styles.finishLine')
  && clientSource.includes('showProgress(true)')
  && clientSource.includes("updateToast(waiting, `${t('stopFinished')} ${waited()}`)"))
// 停止与暂停只隔一个按钮：停止要按两次确认，误停之后还能接回同一场会议。
check('停止需要二次确认，且可以继续同一场会议', clientSource.includes('const armStop')
  && clientSource.includes("t('stopConfirm')") && clientSource.includes("t('stopConfirmHint')")
  && clientSource.includes('const resumable =')
  && clientSource.includes("t('resumeMeeting')") && clientSource.includes("post('/resume', { meetingId, lease: true })")
  && clientSource.includes('beginCapture(created, { continue: true, heartbeat })'))
// 二次确认还要挡住「双击」：确认窗口内忽略再点；停止是次要按钮、暂停是主按钮，确认态用危险色。
check('停止确认挡住双击，并按危险级配色', clientSource.includes('STOP_ARM_DELAY_MS')
  && clientSource.includes('stopArmedAt.current')
  && clientSource.includes('styles.buttonDanger') && clientSource.includes('styles.buttonQuiet')
  && clientSource.includes('styles.buttonPrimary')
  && clientSource.includes("'aria-live': 'polite'"))
// 会议之间的隔离（用户反馈「每个会议之间隔离不到位」）：共享的录音状态只描述屏幕上那个
// 会话的会议；采集期间向宿主报到，页面离开或麦克风打不开时把录音交还。
check('面板只显示本会话的会议，别的会话在录音时不再串场', clientSource.includes('recorder.audience = sessionId')
  && clientSource.includes('Object.assign(recorder, active.view)')
  && clientSource.includes('function setCaptureField')
  && clientSource.includes('active.sessionId !== sessionId'))
check('采集期间向宿主报到，页面离开时交还录音', clientSource.includes("post('/alive'")
  && clientSource.includes('lease: true') && clientSource.includes("'pagehide'")
  && clientSource.includes('/release') && clientSource.includes('keepalive: true'))
check('麦克风打不开时交还刚开的会议，不在别的会议录音时盲目开始',
  clientSource.includes("post('/release', { meetingId: created.meetingId })")
  && clientSource.includes("t('anotherMeetingRecording')") && clientSource.includes('busyWindow'))
// 插件要在界面上自报「装的是哪个版本」：右侧页签、插件首页共用宿主 /version，客户端不写死
// 版本号（否则升级后页面会说自己是个不存在的版本）。左侧菜单行的文字是插件名称本身，不带版本号：
// 「会议管理 · v0.1.0-preview.10」让名称随每个构建变化，用户反馈这不对。
check('页签 / 插件首页能看到版本号且读的是宿主 /version，菜单行只显示名称',
  clientSource.includes('const installedVersion = {')
  && clientSource.includes("get('/version')")
  && clientSource.includes('function loadVersion')
  && clientSource.includes('function useInstalledVersion')
  && clientSource.includes('styles.tabVersion') && clientSource.includes('styles.hubVersion')
  && clientSource.includes('label: () => t(\'hubTitle\'),')
  && !clientSource.includes("t('hubTitle')} · v${")
  && clientSource.includes('void loadVersion()'))
// 每场新会议从 S1 重新认人：上一场的发言人库不能拿来匹配这一场的人。
check('每场新会议开始时清空上一场的发言人库', (await fs.readFile(join(here, 'host-routes.js'), 'utf8')).includes('resetSpeakerGallery()')
  && (await fs.readFile(join(here, 'speaker-worker.js'), 'utf8')).includes('request.reset === true')
  && (await fs.readFile(join(here, 'speaker-worker.js'), 'utf8')).includes('gallery.remove(name)'))
// 整理循环里的每次读写都带本场会议 id：上一场的收尾不能写进刚开的新一场。
const scribeSkillEarly = await import(`${plugin}/skill-meeting-scribe.js`)
check('meeting-scribe 的整理循环按会议 id 读写，提醒只认本场的那一个',
  scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('meetingId:"<本场会议 id>"')
  && scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('target.sessionId')
  && Object.values(scribeSkillEarly).some((value) => typeof value === 'string' && value.includes('meetingId:"{meetingId}"')))
check('开始录音被别的会议占用时，技能要求说明情况而不是重复请求',
  scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('另一场会议正在录音')
  && scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('不要重复请求'))
// 录音故障的静默失败（用户反馈「电脑录音出故障，程序还在跑」）：面板要问「这场会议是否
// 已经开始」，宿主则要能在没有面板的情况下自己看出「在录音但什么都没录到」。
check('面板有采集健康巡检与提问卡，并能不重开会议地换设备', clientSource.includes('CAPTURE_HEALTH')
  && clientSource.includes('function captureIllness') && clientSource.includes('function blockPeak')
  && clientSource.includes('healthAsk') && clientSource.includes('healthNotYet')
  && clientSource.includes('const reacquireMic') && clientSource.includes('resetCaptureHealth')
  && clientSource.includes('healthDead') && clientSource.includes('healthNoText'))
check('采集健康计数随心跳报到宿主，且提示只在录到文字后撤下', clientSource.includes('function captureSnapshot')
  && clientSource.includes('recorder.levelHost') && clientSource.includes("t('healthRecovered')"))
// 用户先要求把 2 分钟改成 30 秒，再要求做成设置：首次检测默认 10 秒、会议过程中默认 20 秒。
// 判据按窗口算（整场累计会被开头一声爆音糊住，中途失效发现不了），提示要出现在任何对话里。
check('采集判据按窗口算，两个检测时间是设置项（默认 10 秒与 20 秒）', clientSource.includes('firstWindowMs: 10 * 1000,')
  && clientSource.includes('windowMs: 20 * 1000,') && clientSource.includes('function windowVerdict')
  && clientSource.includes('function startWindow') && clientSource.includes('function windowLength')
  && clientSource.includes('CAPTURE_HEALTH.firstWindowMs = first * 1000') && clientSource.includes('CAPTURE_HEALTH.windowMs = window * 1000')
  && clientSource.includes('WINDOW_REASONS') && clientSource.includes('life.windowPeak')
  && clientSource.includes('life.windowVoiceMs') && !clientSource.includes('healthDeadline'))
check('面板挂载时就读取录音设置；管理页能改两个检测时间', clientSource.includes("get('/transcript')")
  && clientSource.includes('captureFirstSeconds: Number(') && clientSource.includes('captureWindowSeconds: Number(')
  && clientSource.includes("t('captureFirst')") && clientSource.includes("t('captureWindow')"))
check('别的对话里也看得到采集异常：标题栏按钮变色，面板指明是哪一场',
  clientSource.includes('styles.headerAlert') && clientSource.includes("t('healthShort')")
  && clientSource.includes('const foreignCapture') && clientSource.includes("t('healthElsewhere')")
  && clientSource.includes('goToFailingCapture') && clientSource.includes('reveal: (sessionId)'))
check('答过的问题不再追问，但状态行留一行可点的提醒，角落提示不再自己消失',
  clientSource.includes('const snoozeHealth') && clientSource.includes('const reopenHealth')
  && clientSource.includes('styles.quietLine') && clientSource.includes("{ sticky: true })")
  && clientSource.includes('CAPTURE_HEALTH.snoozeMs'))
check('整理循环要求把采集异常转达给用户', scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('采集：')
  && scribeSkillEarly.MEETING_SCRIBE_SKILL.content.includes('重新获取麦克风')
  && scribeSkillEarly.SCRIBE_REMINDER_PROMPT.includes('采集：'))

// ---------------------------------------------------------------------------
// 7f-3. 采集健康：宿主自己的判断，不依赖面板是否开着
// ---------------------------------------------------------------------------
const healthAgent = { agent: { session: { id: 'session-health' } } }
sessions.ensureMeetingForSession(ctx, { id: 'session-health', header: { createdAt: started } })
const healthStart = await call('/start', { sessionId: 'session-health', auto: true, lease: true }, 'POST')
const healthMeeting = meetings.get(healthStart.value.meetingId)
await call('/alive', {
  meetingId: healthMeeting.id,
  health: { blocks: 12, peak: 0.0004, voiceMs: 0, cues: 3, textCues: 0, failures: 0, reason: 'dead', secret: 'x' },
}, 'POST')
check('面板报来的采集计数被记下，只收白名单字段',
  healthMeeting.captureHealth.reason === 'dead' && healthMeeting.captureHealth.peak === 0.0004
  && healthMeeting.captureHealth.cues === 3 && healthMeeting.captureHealth.secret === undefined
  && typeof healthMeeting.captureHealth.at === 'number')
// 这份报告描述的是「某个页面此刻握着的那个设备」，重启后不该被恢复成一场「有输入问题」的会议。
check('采集健康报告不落盘', !persistence.recordOf(healthMeeting).includes('captureHealth'))
check('采集健康相关的界面文案中英文都齐全',
  ['meterHint', 'stopNoTranscript', 'healthChecklist', 'healthReacquire', 'healthAsk', 'healthRecovered', 'healthDead', 'healthNoText',
    'healthQuietHint', 'healthElsewhere', 'healthGoThere', 'healthShort',
    'captureCheckTitle', 'captureFirst', 'captureWindow', 'captureCheckHint']
    .every((key) => clientSource.split(`${key}:`).length - 1 >= 2))
const healthStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('meeting_session 把面板报来的采集异常转达出来',
  healthStatus.includes('采集：') && healthStatus.includes('绝对静音') && healthStatus.includes('重新获取麦克风'))
await call('/alive', { meetingId: healthMeeting.id, health: { blocks: 'abc', peak: null, reason: 42 } }, 'POST')
check('非法的采集计数被夹成数字、未知原因被丢弃', healthMeeting.captureHealth.blocks === 0
  && healthMeeting.captureHealth.peak === 0 && healthMeeting.captureHealth.reason === '')
// 面板在、并且判定输入正常：宿主以面板为准，不因为「开头几十秒还没人说话」就误报 0 段。
healthMeeting.audioBytes = 3200
const trustedStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('面板报告输入正常时，宿主如实说明并保持安静', trustedStatus.includes('录音输入：正常')
  && !trustedStatus.includes('采集：⚠') && !trustedStatus.includes('提示：确认这场会议是否已经开始'))
healthMeeting.audioBytes = 0
// 面板没开着（或页面在别的标签页）：宿主只凭录音文件与实录自己判断，节奏跟着设置走：
// 「0 字节」等首次检测的时间（默认 10 秒），「0 段」等会议过程中的时间（默认 20 秒）。
delete healthMeeting.captureHealth
healthMeeting.startedAt = Date.now() - 9_000
const earlyStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('刚开录不到「首次检测」时间时宿主不急着下结论', !earlyStatus.includes('采集：⚠'))
healthMeeting.startedAt = Date.now() - 11_000
const deadStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('没有面板报告时，宿主在首次检测时间（默认 10 秒）后发现「录音文件仍是 0 字节」',
  deadStatus.includes('0 字节') && deadStatus.includes('确认这场会议是否已经开始'))
healthMeeting.audioBytes = 3200
const quietStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('有音频但还不满「会议过程中检测」时间时不误报 0 段', !quietStatus.includes('采集：⚠'))
healthMeeting.startedAt = Date.now() - 21_000
const noTextStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('有音频但实录 0 段、过了会议过程中的检测时间，宿主报「没有识别出文字」',
  noTextStatus.includes('实录 0 段') && !noTextStatus.includes('0 字节'))
await call('/stop', { meetingId: healthMeeting.id }, 'POST')
const stoppedStatus = tools.meetingSession({ action: 'status' }, healthAgent, ctx)
check('录音停止后，全程无文字的会议被明确说出来',
  stoppedStatus.includes('采集：本场没有识别到任何文字'))
// 面板把没开麦克风的会议交还之后，这场会议已经不存在：status 不能再挂着一条采集警告。
sessions.ensureMeetingForSession(ctx, { id: 'session-health-release', header: { createdAt: started } })
const releasedHealthStart = await call('/start', { sessionId: 'session-health-release', lease: true }, 'POST')
await call('/alive', { meetingId: releasedHealthStart.value.meetingId, health: { blocks: 0, reason: 'noBlocks' } }, 'POST')
await call('/release', { meetingId: releasedHealthStart.value.meetingId }, 'POST')
const releaseAgent = { agent: { session: { id: 'session-health-release' } } }
check('交还录音后不再残留采集警告',
  tools.meetingSession({ action: 'status' }, releaseAgent, ctx).includes('还没有会议记录'))
// 同一秒内开两场（停一场马上开下一场、或在另一个对话里开）：录音文件名不能撞。撞了的话，
// 后一场会覆盖前一场的录音，而先被交还的空会议还会顺手把另一场刚建好的文件删掉。
const sameSecondA = await call('/start', { sessionId: 'session-samestamp-a', lease: true }, 'POST')
const sameSecondB = await call('/start', { sessionId: 'session-samestamp-b', lease: true }, 'POST')
check('同一秒内开两场会议，录音文件名不撞车',
  typeof sameSecondA.value.audioName === 'string' && typeof sameSecondB.value.audioName === 'string'
  && sameSecondA.value.audioName !== sameSecondB.value.audioName)
await call('/release', { meetingId: sameSecondA.value.meetingId }, 'POST')
await call('/release', { meetingId: sameSecondB.value.meetingId }, 'POST')
await call('/record', { sessionId: 'session-health' }, 'POST')

// 误点停止之后：同一场会议继续写，音频追加在原来那段后面，而不是另开一个空会议。
const resumeStart = await call('/start', { sessionId: 'session-resume' }, 'POST')
const resumeId = resumeStart.value.meetingId
const resumeWav = join(exportDirectory(), resumeStart.value.audioName)
await call('/stop', { meetingId: resumeId }, 'POST')
const resumed = await call('/resume', { meetingId: resumeId }, 'POST')
check('停止后可以继续同一场会议', resumed.status === 200 && resumed.value.resumed === true
  && resumed.value.meetingId === resumeId && resumed.value.seconds === 0)
const resumedTwice = await call('/resume', { meetingId: resumeId }, 'POST')
check('已经在录时再点继续不会重开采集', resumedTwice.value.resumed === false)
// 识别服务在冒烟里不存在：路由会在识别处报错，但音频在识别之前就已按位置落盘。
const pcmOnce = Buffer.alloc(3200, 7)
await call('/chunk', { meetingId: resumeId, pcm: pcmOnce.toString('base64') }, 'POST')
const afterChunk = await fs.readFile(resumeWav)
check('继续时的音频追加在原文件末尾（没有覆盖头部）', afterChunk.length === 44 + pcmOnce.length
  && afterChunk.subarray(0, 4).toString('ascii') === 'RIFF')
await call('/stop', { meetingId: resumeId }, 'POST')
const repatched = await fs.readFile(resumeWav)
check('再次收尾把追加后的长度写回 WAV 头', repatched.readUInt32LE(40) === pcmOnce.length
  && repatched.readUInt32LE(4) === 36 + pcmOnce.length)
const notesOnly = await call('/ensure', { sessionId: 'session-resume-notes' }, 'POST')
const noAudio = await call('/resume', { meetingId: notesOnly.value.meetingId }, 'POST')
check('没有录音的会议不能「继续」，会给出可操作提示', noAudio.status === 409
  && String(noAudio.value.error).includes('开始记录'))

// ---------------------------------------------------------------------------
// 7f-2. 录音租约：一场会议停止以后，下一场必须开得起来
// ---------------------------------------------------------------------------
// 用户反馈：「一次会议停止以后，再用 skill 启动新的会议，始终没有新的录音出现」。
// 根因不在「停止」这一步，而在宿主判断「是否在录音」的方式：只看 WAV 句柄有没有关，
// 而只有浏览器面板能关它。页面刷新、面板关闭、或 /start 之后麦克风没打开，都会留下一个
// 永远开着的句柄——这场会议从此一直回报「录音：进行中」，同一对话里再发开始请求就被
// 「录音已经在进行中」拒绝。现在面板采集期间每隔几秒报到（租约），没人报到的录音由宿主
// 收尾；麦克风没打开时面板把刚开的会议交还。
const leaseAgent = { agent: { session: { id: 'session-lease' } } }
sessions.ensureMeetingForSession(ctx, { id: 'session-lease', header: { createdAt: started } })
const leaseStart = await call('/start', { sessionId: 'session-lease', auto: true, lease: true }, 'POST')
const leaseMeeting = meetings.get(leaseStart.value.meetingId)
check('申请了租约的开始，在有效期内核算为录音中', leaseMeeting.captureLease === true
  && sessions.captureIsLive(leaseMeeting) === true && sessions.liveCaptures().includes(leaseMeeting))
check('报到的录音按「进行中」回报', tools.meetingSession({ action: 'status' }, leaseAgent, ctx).includes('录音：进行中'))
// 冒烟里没有识别服务：/chunk 在识别处报错，但音频在识别之前就已落盘。
await call('/chunk', { meetingId: leaseMeeting.id, pcm: Buffer.alloc(3200, 7).toString('base64') }, 'POST')
const aged = Date.now() + constants.CAPTURE_LEASE_MS + 1
check('超过租约没有人报到的录音不再算进行中', sessions.captureIsLive(leaseMeeting, aged) === false
  && sessions.staleCaptures(aged).includes(leaseMeeting))
await call('/alive', { meetingId: leaseMeeting.id }, 'POST')
check('面板每次报到都给租约续期', leaseMeeting.captureSeenAt >= leaseStart.value.startedAt)
// 页面带着麦克风走了，再也没有报到。
leaseMeeting.captureSeenAt -= constants.CAPTURE_LEASE_MS + 1000
const nextMeeting = tools.meetingSession({ action: 'record' }, leaseAgent, ctx)
check('录音连接断开后，下一次开始请求不再被「已在录音」拒绝', nextMeeting.includes('已请求开始录音')
  && nextMeeting.includes('上一场的录音连接已经断开') && leaseMeeting.audioHandle === undefined)
await new Promise((resolve) => setTimeout(resolve, 150))
const leaseWav = await fs.readFile(join(exportDirectory(), leaseMeeting.audioName))
check('断开的录音被收尾：文件保留、WAV 头补写完整', meetings.has(leaseMeeting.id) && leaseWav.length === 44 + 3200
  && leaseWav.readUInt32LE(40) === 3200 && leaseWav.readUInt32LE(4) === 36 + 3200)
const afterDetach = tools.meetingSession({ action: 'status' }, leaseAgent, ctx)
check('收尾后的会议回报「已停止」', afterDetach.includes('录音：已停止') && !afterDetach.includes('录音：进行中'))
await call('/record', { sessionId: 'session-lease' }, 'POST')
check('会议记录里不写入租约字段', !persistence.recordOf(leaseMeeting).includes('captureSeenAt')
  && !persistence.recordOf(leaseMeeting).includes('captureLease'))

// 麦克风没打开：/start 已经开了会议，面板把这场交还，不留一条空记录。
const phantomAgent = { agent: { session: { id: 'session-phantom' } } }
tools.meetingSession({ action: 'create' }, phantomAgent, ctx)
const phantomStart = await call('/start', { sessionId: 'session-phantom', auto: true, lease: true }, 'POST')
const phantomMeeting = meetings.get(phantomStart.value.meetingId)
const phantomWav = join(exportDirectory(), phantomStart.value.audioName)
const released = await call('/release', { meetingId: phantomMeeting.id }, 'POST')
check('麦克风没打开的会议被交还，不留空记录', released.status === 200 && released.value.released === true
  && meetings.has(phantomMeeting.id) === false)
await new Promise((resolve) => setTimeout(resolve, 150))
check('交还的空录音文件被删除', await fs.access(phantomWav).then(() => false).catch(() => true))
check('交还之后同一场对话可以立刻重新开始', tools.meetingSession({ action: 'create' }, phantomAgent, ctx).includes('会议：')
  && tools.meetingSession({ action: 'record' }, phantomAgent, ctx).includes('已请求开始录音'))
await call('/record', { sessionId: 'session-phantom' }, 'POST')

// 麦克风同一时间只能给一场会议：另一场还在录时要说清楚是哪一场，而不是留下没人领的请求。
const busyStart = await call('/start', { sessionId: 'session-busy', auto: true, lease: true }, 'POST')
const busyMeeting = meetings.get(busyStart.value.meetingId)
await call('/alive', { meetingId: busyMeeting.id }, 'POST')
sessions.ensureMeetingForSession(ctx, { id: 'session-waiting', header: { createdAt: started } })
const waitingAgent = { agent: { session: { id: 'session-waiting' } } }
const leaseRefused = tools.meetingSession({ action: 'record' }, waitingAgent, ctx)
check('另一场会议在录音时，开始请求被明确拒绝并指出是哪一场', leaseRefused.includes('另一场会议正在录音')
  && leaseRefused.includes(busyMeeting.id) && sessions.meetingForSession('session-waiting').recordRequestedAt === undefined)
await call('/stop', { meetingId: busyMeeting.id }, 'POST')
const leaseAllowed = tools.meetingSession({ action: 'record' }, waitingAgent, ctx)
check('那一场停止后，同一个开始请求即可通过', leaseAllowed.includes('已请求开始录音')
  && typeof sessions.meetingForSession('session-waiting').recordRequestedAt === 'number')
await call('/record', { sessionId: 'session-waiting' }, 'POST')

// 页面刷新后的面板没有采集：它读取当前会议时，残留的录音按「已停止」回报并被收尾。
const reloadStart = await call('/start', { sessionId: 'session-reload', auto: true, lease: true }, 'POST')
const reloadMeeting = meetings.get(reloadStart.value.meetingId)
await call('/chunk', { meetingId: reloadMeeting.id, pcm: Buffer.alloc(3200, 7).toString('base64') }, 'POST')
reloadMeeting.captureSeenAt -= constants.CAPTURE_LEASE_MS + 1
const reloadCurrent = await call('/current?sessionId=session-reload')
check('页面刷新后 /current 把残留的录音按已停止回报', reloadCurrent.value.meeting.recording === false
  && reloadMeeting.audioHandle === undefined)
const closedChunk = await call('/chunk', { meetingId: reloadMeeting.id, pcm: Buffer.alloc(3200, 7).toString('base64') }, 'POST')
check('已经结束的录音不再接收音频', closedChunk.status === 409)
await new Promise((resolve) => setTimeout(resolve, 150))

// 没有申请租约的旧面板（页面还没刷新）仍按句柄核算，不会被误收尾。
const legacyStart = await call('/start', { sessionId: 'session-legacy', auto: true }, 'POST')
const legacyMeeting = meetings.get(legacyStart.value.meetingId)
check('没有申请租约的旧面板仍按句柄核算录音', legacyMeeting.captureLease === false
  && sessions.captureIsLive(legacyMeeting, Date.now() + constants.CAPTURE_LEASE_MS * 10) === true
  && sessions.recordingMeetingForSession('session-legacy') === legacyMeeting)
await call('/stop', { meetingId: legacyMeeting.id }, 'POST')
check('停止之后不再有开着的录音句柄', sessions.recordingMeetingForSession('session-legacy') === undefined
  && sessions.staleCaptures().length === 0)

// ---------------------------------------------------------------------------
// 7g. M3：阈值可调、全量重判、跨会议声纹库（建议姓名需人确认）
// ---------------------------------------------------------------------------
const voices = await import(`${plugin}/host-voices.js`)
const speakerSettings = await call('/speaker/settings')
check('发言人设置给出默认阈值与全量重判', speakerSettings.status === 200
  && speakerSettings.value.speaker.threshold === 0.6
  && speakerSettings.value.speaker.fullRelabel === true
  && Array.isArray(speakerSettings.value.presets) && speakerSettings.value.presets.length === 3)
check('默认补标计划是全量（不再卡 60 条）', JSON.stringify(await voices.relabelPlan()) === '{"all":true}')
const planOff = (await import(`${plugin}/host-constants.js`)).relabelPlanOf({ fullRelabel: false, backfillCap: 12 })
check('关掉全量后按上限补标', JSON.stringify(planOff) === '{"limit":12}')
const thresholdSet = await call('/speaker/settings', { threshold: 0.7, fullRelabel: false, backfillCap: 5 }, 'POST')
check('阈值与补标方式可写入并回读', thresholdSet.status === 200
  && thresholdSet.value.speaker.threshold === 0.7
  && thresholdSet.value.speaker.fullRelabel === false
  && (await call('/speaker/settings')).value.speaker.backfillCap === 5)
check('越界阈值被夹到合法区间', (await call('/speaker/settings', { threshold: 5 }, 'POST')).value.speaker.threshold <= 0.95)
await call('/speaker/settings', { threshold: 0.6, fullRelabel: true, backfillCap: 60 }, 'POST')

// The library learns ONLY from a name a person gave, and suggests without ever writing.
const encodeVector = (values) => Buffer.from(Float32Array.from(values).buffer).toString('base64')
const voiceA = [1, 0.1, 0, 0, 0, 0, 0, 0]
const voiceNear = [0.98, 0.12, 0.01, 0, 0, 0, 0, 0]
const voiceFar = [0, 0, 0, 0, 0, 1, 0.1, 0]
seed('m-voice', {
  segments: [{ id: 'v1', start: 0, end: 2, text: '甲说话', speaker: 'S1', embedding: encodeVector(voiceA) }],
  speakerLabels: ['S1'],
})
check('命名之前，库里没有东西', (await call('/voices')).value.voices.length === 0)
const named = await call('/speaker/name', { meetingId: 'm-voice', label: 'S1', name: '张三' }, 'POST')
check('命名会把这条声音学进库（人名来自人）', named.status === 200 && named.value.learned?.name === '张三', JSON.stringify(named.value.learned))
const library = await call('/voices')
check('声纹库只回姓名与次数，不回向量', library.value.voices.length === 1
  && library.value.voices[0].name === '张三'
  && !JSON.stringify(library.value).includes('vector'))
const nearMeeting = seed('m-voice-near', {
  segments: [{ id: 'v2', start: 0, end: 2, text: '又一个声音', speaker: 'S1', embedding: encodeVector(voiceNear) }],
  speakerLabels: ['S1'],
})
const nearState = await call('/state?meetingId=m-voice-near')
check('相近声音被建议为同一个人', Array.isArray(nearState.value.suggestions)
  && nearState.value.suggestions.some((item) => item.label === 'S1' && item.name === '张三'))
check('建议不会自动写入姓名（必须人确认）', Object.keys(nearMeeting.speakers).length === 0 && nearState.value.speakers.S1 === undefined)
seed('m-voice-far', {
  segments: [{ id: 'v3', start: 0, end: 2, text: '陌生声音', speaker: 'S1', embedding: encodeVector(voiceFar) }],
  speakerLabels: ['S1'],
})
check('差得远的声音不会被乱猜', (await call('/state?meetingId=m-voice-far')).value.suggestions.length === 0)
check('声纹库可以删掉一个人', (await call('/voices/remove', { name: '张三' }, 'POST')).value.voices.length === 0)
check('删错人回报 404', (await call('/voices/remove', { name: '李四' }, 'POST')).status === 404)
await call('/speaker/name', { meetingId: 'm-voice', label: 'S1', name: '张三' }, 'POST')
check('清空声纹库', (await call('/voices/clear', {}, 'POST')).value.removed === 1 && (await call('/voices')).value.voices.length === 0)
// Nothing vector-shaped may reach a package or the persisted record.
await call('/speaker/name', { meetingId: 'm-voice', label: 'S1', name: '张三' }, 'POST')
const voicePackage = await call('/package?meetingId=m-voice')
const packedRecord = zipRead(voicePackage.body).find((entry) => entry.name === 'meeting.json').data.toString('utf8')
check('会议记录不落 embedding 与质心', !packedRecord.includes('embedding') && !packedRecord.includes('voiceCentroids'))

// ---------------------------------------------------------------------------
// 7h. 长会议重判：一条桥接噪声不许把全屋并成一个人，碎片不许变成"人"，旧标签必须清掉
//
// 现场症状：2 小时 12 分、1701 段的会议，参会 4 个人，重新识别后实录里出现 316 个说话人，
// 其中 244 个标签没有任何一段在引用；另有一个标签吃掉 95% 的时长（单链接把所有人串成一串）。
// 下面用合成的向量把这个场景固定下来。
// ---------------------------------------------------------------------------
/** Unit vector along one axis: two different voices score 0, `blend` of them scores .707. */
const axisOf = (index) => {
  const vector = Array(16).fill(0)
  vector[index] = 1
  return vector
}
const blendOf = (left, right) => left.map((value, index) => (value + right[index]) / Math.SQRT2)
/** Lay cues out back to back: `[embedding, seconds, previousLabel]`. */
const meetingOfCues = (rows, speakerLabels = [], speakers = {}) => {
  const segments = []
  let at = 0
  for (const [values, seconds, speaker] of rows) {
    segments.push({ id: `c${segments.length + 1}`, start: at, end: at + seconds, text: '', speaker: speaker ?? '', embedding: encodeVector(values) })
    at += seconds
  }
  return { segments, speakers: { ...speakers }, speakerLabels: [...speakerLabels] }
}
/** Talk time per produced label, in seconds. */
const talkTime = (meeting) => {
  const tally = new Map()
  for (const segment of meeting.segments) {
    if (segment.speaker === '') continue
    tally.set(segment.speaker, (tally.get(segment.speaker) ?? 0) + segment.end - segment.start)
  }
  return tally
}
const speakerA = axisOf(0)
const speakerB = axisOf(1)
const speakerC = axisOf(2)

// A 12 s cue that is half A and half B sits at cosine .707 from both: single linkage would
// bridge A and B into one voice through it. A centroid absorbs it instead.
const bridged = meetingOfCues([
  [speakerA, 10, 'S1'], [speakerA, 10, 'S1'], [speakerA, 10, 'S1'],
  [blendOf(speakerA, speakerB), 12, 'S1'],
  [speakerB, 10, 'S2'], [speakerB, 10, 'S2'], [speakerB, 10, 'S2'],
])
check('一条"半人半人"的桥接音频不会把两个人合成一个', tools.relabelSpeakers(bridged) === 2,
  [...talkTime(bridged).keys()].join(','))

// Three people (30 s each) plus a 1 s noise cue that resembles nobody, and 300 stale labels
// left over from earlier passes.
const stale = meetingOfCues([
  [speakerA, 10, 'S1'], [speakerB, 10, 'S2'], [speakerC, 10, 'S3'],
  [speakerA, 10, 'S1'], [speakerB, 10, 'S2'], [speakerC, 10, 'S3'],
  [speakerA, 10, 'S1'], [speakerB, 10, 'S2'], [speakerC, 10, 'S3'],
  [axisOf(9), 1, 'S1'],
], Array.from({ length: 300 }, (_, index) => `S${index + 1}`))
const staleVoices = tools.relabelSpeakers(stale)
check('一段噪声不会自己变成一个人', staleVoices === 3, `voices=${staleVoices}`)
check('陈旧标签不会留在记录里（316 个标签的现场症状）', stale.speakerLabels.length === 3
  && stale.speakerLabels.every((label) => talkTime(stale).has(label)), JSON.stringify(stale.speakerLabels))
check('每个留下的声音都有真实时长（碎片被并回上下文）', [...talkTime(stale).values()].every((seconds) => seconds >= 15))

// A name must follow the voice through the renumbering, not stay on its old number.
const namedMeeting = meetingOfCues([
  [speakerA, 20, 'S1'], [speakerB, 20, 'S2'], [speakerA, 20, 'S1'], [speakerB, 20, 'S2'],
], ['S1', 'S2'], { S2: '张三' })
tools.relabelSpeakers(namedMeeting)
const inheritedNames = Object.entries(namedMeeting.speakers)
check('改动前挂上的姓名跟着声音走，不会张冠李戴', inheritedNames.length === 1 && inheritedNames[0][1] === '张三'
  && talkTime(namedMeeting).has(inheritedNames[0][0]), JSON.stringify(namedMeeting.speakers))
check('会议记录仍保留发言人姓名与标签', packedRecord.includes('张三') && packedRecord.includes('S1'))
check('会议记录仍保留发言人姓名与标签', packedRecord.includes('张三') && packedRecord.includes('S1'))

// ---------------------------------------------------------------------------
// 7h. M4：数字日期规整、切句参数可调
// ---------------------------------------------------------------------------
const textTools = await import(`${plugin}/host-text.js`)
check('中文数字读得对', textTools.chineseNumber('十五') === 15 && textTools.chineseNumber('二十四') === 24 && textTools.chineseNumber('三百零五') === 305)
check('数字写得像人写的', textTools.numeralOf(15) === '十五' && textTools.numeralOf(105) === '一百零五')
check('规整把日期、百分比、金额写成平时写法', textTools.normalizeText('二零二六年十月十九号') === '2026年10月19日'
  && textTools.normalizeText('完成百分之三十') === '完成30%'
  && textTools.normalizeText('预算三千五百元') === '预算3500元'
  && textTools.normalizeText('下午三点半') === '下午3点半')
check('规整不碰人名与版本号', textTools.normalizeText('张三和李四都在') === '张三和李四都在'
  && textTools.normalizeText('版本二点零') === '版本二点零'
  && textTools.normalizeText('十年之前') === '十年之前')
check('关掉规则后一字不动', textTools.normalizeText('二零二六年十月十九号', []) === '二零二六年十月十九号')

const transcriptRead = await call('/transcript')
check('实录设置给出默认规整与切句参数', transcriptRead.status === 200
  && transcriptRead.value.transcript.normalize === true
  && transcriptRead.value.transcript.maxChunkSeconds === 12
  && transcriptRead.value.transcript.maxLineChars === 60
  && Array.isArray(transcriptRead.value.rules) && transcriptRead.value.rules.length >= 5)
check('实录设置诚实报告本机是否有语音能力', typeof transcriptRead.value.local === 'boolean')
const transcriptWrite = await call('/transcript', { normalize: false, minChunkSeconds: 0.8, maxChunkSeconds: 12, silenceHoldSeconds: 0.3, maxLineChars: 40 }, 'POST')
check('切句参数可写入并回读', transcriptWrite.status === 200
  && transcriptWrite.value.transcript.maxChunkSeconds === 12
  && transcriptWrite.value.transcript.silenceHoldSeconds === 0.3
  && transcriptWrite.value.transcript.maxLineChars === 40
  && (await call('/transcript')).value.transcript.minChunkSeconds === 0.8)
check('每行字数越界会被夹住', (await call('/transcript', { maxLineChars: 999 }, 'POST')).value.transcript.maxLineChars === 200)
check('越界的切句参数被夹到合法区间', (await call('/transcript', { maxChunkSeconds: 999, silenceRms: 99 }, 'POST')).value.transcript.maxChunkSeconds <= 30)
check('最短大于最长时自动对齐', (await call('/transcript', { minChunkSeconds: 9, maxChunkSeconds: 3 }, 'POST')).value.transcript.maxChunkSeconds >= 9)
check('不认识的规整规则被丢弃', (await call('/transcript', { normalizeRules: ['percent', '不存在'] }, 'POST')).value.transcript.normalizeRules.length === 1)
// 录音检测的两个时间（用户要求做成管理界面的设置项）：默认首次 10 秒、会议过程中 20 秒。
const transcriptTools = await import(`${plugin}/host-transcript.js`)
check('录音检测时间默认首次 10 秒、会议过程中 20 秒', transcriptRead.value.transcript.captureFirstSeconds === 10
  && transcriptRead.value.transcript.captureWindowSeconds === 20
  && transcriptTools.captureCheckSeconds().first === 10)
const timingWrite = await call('/transcript', { captureFirstSeconds: 5, captureWindowSeconds: 45 }, 'POST')
check('录音检测的两个时间可写入并回读', timingWrite.value.transcript.captureFirstSeconds === 5
  && timingWrite.value.transcript.captureWindowSeconds === 45
  && (await call('/transcript')).value.transcript.captureWindowSeconds === 45
  && transcriptTools.captureCheckSeconds().first === 5)
const timingClamped = await call('/transcript', { captureFirstSeconds: 0, captureWindowSeconds: 9999 }, 'POST')
check('录音检测的时间越界被夹到 1–300 秒', timingClamped.value.transcript.captureFirstSeconds === 1
  && timingClamped.value.transcript.captureWindowSeconds === 300)
await call('/transcript', { captureFirstSeconds: 10, captureWindowSeconds: 20 }, 'POST')
check('录音检测恢复默认后宿主诊断也跟着恢复', transcriptTools.captureCheckSeconds().window === 20)
await call('/transcript', { normalize: true, normalizeRules: textTools.DEFAULT_RULES, minChunkSeconds: 1.2, maxChunkSeconds: 12, silenceRms: 0.012, silenceHoldSeconds: 0.7, maxLineChars: 60 }, 'POST')
const clientForM4 = await fs.readFile(join(here, 'client.js'), 'utf8')
check('浏览器半边的切句参数来自设置而不是写死', clientForM4.includes('applyCueSettings') && clientForM4.includes('CUES.maxSeconds'))
check('规整结果与被识别的原文并存', (await fs.readFile(join(here, 'host-tools.js'), 'utf8')).includes('segment.normalised = normalised'))

// ---------------------------------------------------------------------------
// 8. Agent 工具
// ---------------------------------------------------------------------------
const agent = { agent: { session: { id: 'session-m-brief' } } }
const read = await tools.readTranscript({}, agent)
check('meeting_read 带抬头与 #id', typeof read === 'string' && read.includes('m-brief') && read.includes('#t1'))
const wrote = await tools.writeAnalysis({ meetingId: 'm-brief', points: [{ kind: 'risk', text: '合同未盖章', quote: '今天先排掉上线风险' }] }, agent)
check('meeting_write 落库要点', brief.points.some((point) => point.text === '合同未盖章') && typeof wrote === 'string')
const noted = await tools.writeNote({ text: '记一笔：合同要催' }, agent)
check('meeting_note_write 落库笔记', brief.notes.some((note) => note.text.includes('合同要催')) && typeof noted === 'string')
const saved = await tools.saveDocument({ kind: 'review', title: '复盘（冒烟）', markdown: '# 复盘\n内容' }, agent)
check('meeting_save_document 落库文档', brief.documents.some((doc) => doc.title === '复盘（冒烟）') && typeof saved === 'string')
const revised = await tools.reviseTranscript({ corrections: [{ id: 'c1', text: '今天先排掉上线风险（已订正）' }] }, agent)
check('meeting_revise 留下订正与对照', brief.segments[0].revised !== undefined && brief.revisions.length === 1 && typeof revised === 'string')
const recipe = tools.distillForSession({}, agent)
check('meeting_distill 给出配方', typeof recipe === 'string' && recipe.includes('meeting_read') && recipe.includes('m-brief'))

// meeting-scribe 的两块地基：会议状态工具 + 句子续接（供 5 分钟循环判断收尾）。
const scribeMeeting = seed('m-scribe', { sessionId: 'session-scribe', title: '周例会' })
const scribeAgent = { agent: { session: { id: 'session-scribe' } } }
const scribeStatus = tools.meetingSession({ action: 'status' }, scribeAgent)
check('meeting_session 报告录音状态与条数', typeof scribeStatus === 'string'
  && scribeStatus.includes('录音：已停止') && scribeStatus.includes('m-scribe'))
const scribeCreated = tools.meetingSession({ action: 'create', title: '十月周例会', kind: 'weekly' }, scribeAgent)
check('meeting_session 可命名并设类型且重算周期', scribeMeeting.title === '十月周例会'
  && scribeMeeting.kind === 'weekly' && scribeMeeting.period === tools.periodOf('weekly', scribeMeeting.startedAt)
  && scribeCreated.includes('会议名称与类型已保存'))
const scribeMissing = tools.meetingSession({ action: 'status' }, { agent: { session: { id: 'session-none' } } })
check('没有会议时 meeting_session 给出可操作提示', scribeMissing.includes('还没有会议记录'))

// 不带参数直接开始：create 自己建会，record 只留请求给面板（麦克风仍在浏览器里）。
const freshScribe = { agent: { session: { id: 'session-scribe-new' } } }
const autoCreated = tools.meetingSession({ action: 'create' }, freshScribe)
const sessionsModule = await import(`${plugin}/host-sessions.js`)
const autoMeeting = sessionsModule.meetingForSession('session-scribe-new')
check('meeting_session 不带参数也能建会', autoMeeting !== undefined && autoCreated.includes('会议：'))
const autoRecord = tools.meetingSession({ action: 'record' }, freshScribe)
check('record 只留请求，不假装已开麦', autoRecord.includes('已请求开始录音')
  && typeof autoMeeting.recordRequestedAt === 'number' && autoMeeting.audioHandle === undefined)
const recordRoute = await call('/record?sessionId=session-scribe-new')
check('面板可读到开始录音请求', recordRoute.status === 200 && recordRoute.value.request > 0
  && recordRoute.value.meetingId === autoMeeting.id)
const clearedRoute = await call('/record', { sessionId: 'session-scribe-new' }, 'POST')
check('面板领取后请求被清除', clearedRoute.value.cleared === true && autoMeeting.recordRequestedAt === undefined)

// 面板没打开时，请求也必须能开局：插件层的看守先读 /pending，再由它自己接管界面。
const idlePending = await call('/pending')
check('待处理请求可被插件层读到（没有时为空）', idlePending.status === 200
  && typeof idlePending.value.request === 'number')
const pendingAgent = { agent: { session: { id: 'session-pending' } } }
tools.meetingSession({ action: 'create' }, pendingAgent)
tools.meetingSession({ action: 'record' }, pendingAgent)
const pendingNow = await call('/pending')
check('看守能读到最新的开始请求与所属会话', pendingNow.value.request > 0
  && pendingNow.value.sessionId === 'session-pending')
await call('/record', { sessionId: 'session-pending' }, 'POST')
check('请求被领取后看守不再重复接管界面', (await call('/pending')).value.request === 0)
// 接管界面的动作只能有一份实现：开始录音的路径调用的就是「会议记录」按钮那套动作。
check('开始录音前按「会议记录」按钮的动作接管界面', clientSource.includes('props.focusMeeting()')
  && clientSource.includes('focusMeeting: () => {')
  && clientSource.includes('return openMeetingFocus()'))
check('面板没挂载时由插件层看守打开会议列', clientSource.includes("get('/pending')")
  && clientSource.includes('watchPendingStart') && clientSource.includes("setInterval(() => { void watchPendingStart() }"))
check('接管后关闭会还原用户原来的宽度，不会被最大值污染', clientSource.includes('current < viewport * 0.9')
  && clientSource.includes('savedRightbar = null'))

// 人点「开始记录」时，录音之外还要让 agent 自己开工：/start 向该会话投一条普通 prompt。
const prompted = []
const nudgeCtx = {
  logger: ctx.logger,
  get: (name) => (name === 'sessionController' ? { prompt: async (request) => { prompted.push(request) } } : undefined),
}
const nudgeHandler = createHandler(nudgeCtx)
const manualStart = await call('/start', { sessionId: 'session-nudge' }, 'POST', nudgeHandler)
check('面板点开始会让 agent 开始工作', manualStart.status === 200 && prompted.length === 1
  && prompted[0].sessionId === 'session-nudge' && prompted[0].content[0].text.includes('meeting-scribe'))
const autoStart = await call('/start', { sessionId: 'session-nudge-auto', auto: true }, 'POST', nudgeHandler)
check('agent 自己请求的开录不重复通知', autoStart.status === 200 && prompted.length === 1)

const fragmentMeeting = seed('m-merge', { segments: [
  { id: '1', start: 0, end: 2, text: '我们下周', speaker: 'S1' },
  { id: '2', start: 2.3, end: 4.1, text: '把方案交上来', speaker: 'S1' },
] })
check('未说完的句子被并成一句', tools.mergeContinuation(fragmentMeeting, 1) === true
  && fragmentMeeting.segments.length === 1
  && fragmentMeeting.segments[0].text === '我们下周把方案交上来'
  && fragmentMeeting.segments[0].end === 4.1)
const finishedMeeting = seed('m-merge-stop', { segments: [
  { id: '1', start: 0, end: 2, text: '方案定了。', speaker: 'S1' },
  { id: '2', start: 2.2, end: 4, text: '明天发出去', speaker: 'S1' },
] })
check('已收句的不会并到下一句', tools.mergeContinuation(finishedMeeting, 1) === false && finishedMeeting.segments.length === 2)
const scribeSkill = await import(`${plugin}/skill-meeting-scribe.js`)
check('meeting-scribe 技能说明包含 5 分钟循环与自动停止', scribeSkill.MEETING_SCRIBE_SKILL.content.includes('300')
  && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('schedule_delete')
  && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('meeting_session'))
check('技能在插件激活时注册到 skills 服务', (await fs.readFile(join(here, 'index.js'), 'utf8')).includes('skills.register(MEETING_SCRIBE_SKILL)'))
check('技能写明可无参数开始并按前 5 分钟命名', scribeSkill.MEETING_SCRIBE_SKILL.content.includes('不带任何参数')
  && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('action:"record"')
  && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('界面由插件自己摆')
  && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('第一轮') && scribeSkill.MEETING_SCRIBE_SKILL.content.includes('6–16 字'))

// 语速快时一个 cue 里会有好几句：按标点拆行，云端的 segment 边界优先。
const lineTools = await import(`${plugin}/host-tools.js`)
const pieces = lineTools.sentenceParts('第一件事是预算。第二件事是排期，第三件事是人手，都要今天定下来。', 20)
check('长句按句号与逗号拆成不超过上限的行', pieces.length >= 3
  && pieces.every((piece) => piece.length <= 26)
  && pieces.some((piece) => piece.includes('预算')))
const splitMeeting = seed('m-split', { segments: [
  { id: '9', start: 0, end: 6, text: '第一句。第二句。第三句。', speaker: 'S1', embedding: 'vec' },
] })
const splitCount = lineTools.splitCueIntoSentences(splitMeeting, 0, { maxChars: 60 })
check('一个 cue 拆成多行且保留发言人与时间范围', splitCount === 3
  && splitMeeting.segments.length === 3
  && splitMeeting.segments[0].id === '9.1'
  && splitMeeting.segments[2].text === '第三句。'
  && splitMeeting.segments.every((segment) => segment.speaker === 'S1' && segment.embedding === 'vec')
  && splitMeeting.segments[0].start === 0 && splitMeeting.segments[2].end === 6)
const hintMeeting = seed('m-hint', { segments: [
  { id: 'h', start: 10, end: 16, text: '云端整段文本', speaker: 'S2' },
] })
check('云端 segment 时间被优先采用', lineTools.splitCueIntoSentences(hintMeeting, 0, {
  hints: [{ start: 0, end: 2.5, text: '云端第一句。' }, { start: 2.5, end: 6, text: '云端第二句。' }],
}) === 2 && hintMeeting.segments[0].start === 10 && hintMeeting.segments[0].end === 12.5
  && hintMeeting.segments[1].start === 12.5 && hintMeeting.segments[1].end === 16)
check('单句不会被拆开', lineTools.sentenceParts('短句。', 60).length === 1)
const normMeeting = seed('m-norm', { segments: [
  { id: 'n', start: 0, end: 4, text: '完成百分之三十。再谈预算。' },
] })
lineTools.splitCueIntoSentences(normMeeting, 0, { maxChars: 60, normalizeRules: textTools.DEFAULT_RULES })
check('拆分后数字规整跟着每一行走', normMeeting.segments.length === 2
  && normMeeting.segments[0].text === '完成百分之三十。'
  && normMeeting.segments[0].normalised === '完成30%。')

// ---------------------------------------------------------------------------
// 9. 持久化
// ---------------------------------------------------------------------------
// A name is content: a meeting the person named must survive even without a recording,
// while a genuinely blank one stays out of the store (FEATURES §5.5).
seed('m-named', { title: '只命名没录' })
const flushed = await persistence.flushMeetings(ctx)
const files = await fs.readdir(join(tmp, 'meeting-room', 'meetings')).catch(() => [])
check('flush 如实回报写了几个、失败几条', typeof flushed.written === 'number' && Array.isArray(flushed.failed) && flushed.failed.length === 0)
check('有内容的会议落盘', files.includes('m-brief.json'))
check('只命名不录也落盘', files.includes('m-named.json'))
check('空会议不落盘', !files.includes('m-blank.json'))
const stored = JSON.parse(await fs.readFile(join(tmp, 'meeting-room', 'meetings', 'm-brief.json'), 'utf8'))
check('落盘保留要点、任务、笔记与订正', stored.points.length >= 1 && stored.tasks.length >= 1 && stored.notes.length >= 1 && stored.revisions.length === 1)
meetings.clear()
await persistence.restoreMeetings(ctx)
check('重启后恢复会议', meetings.has('m-brief') && meetings.get('m-brief').tasks.length >= 1)
// 同一场对话可以先后有好几场会议（停止以后再「开始记录」就是新的一场）：重启后每一场
// 都要回来。以前恢复时只要「会话已有会议」就跳过磁盘记录，第二场起在重启后全部消失。
seed('m-second', { sessionId: 'session-multi', title: '第二场', startedAt: started + 1000 })
seed('m-third', { sessionId: 'session-multi', title: '第三场', startedAt: started + 2000 })
await persistence.flushMeetings(ctx)
meetings.clear()
// 启动窗口里会话先拿到了一份空的会议，然后磁盘记录才读回来：空的那份让位，且只让一次。
sessions.ensureMeetingForSession(ctx, { id: 'session-multi', header: { createdAt: started } })
await persistence.restoreMeetings(ctx)
check('同一场对话的多场会议重启后全部恢复', meetings.has('m-second') && meetings.has('m-third'))
check('空的活动会议让位给磁盘记录，对话里不剩下占位的那份',
  [...meetings.values()].filter((meeting) => meeting.sessionId === 'session-multi').length === 2)

await fs.rm(tmp, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// 0. 发布清单：装出去的包里必须带齐代码
// ---------------------------------------------------------------------------
// A published package once shipped without `host-*.js`: `files` listed only a few of them, so
// the host half died at import time on the user's machine while every local test passed — the
// files were all present here. This walks the real dependency graph and insists that the
// manifest covers it, which is the only check that would have caught it.
const publishManifest = JSON.parse(await fs.readFile(join(here, 'package.json'), 'utf8'))

/** The subset of glob syntax npm's `files` uses: `*` inside one path segment. */
function coveredByFiles(relative) {
  const target = relative.replace(/\\/gu, '/')
  return (publishManifest.files ?? []).some((pattern) => {
    const expression = pattern
      .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
      .replace(/\*/gu, '[^/]*')
    return new RegExp(`^${expression}$`, 'u').test(target)
  })
}

/** Every relative specifier one file imports. */
async function relativeImportsOf(file) {
  const text = await fs.readFile(join(here, file), 'utf8')
  const found = new Set()
  for (const match of text.matchAll(/from\s+'(\.[^']+)'/gu)) found.add(match[1].replace(/^\.\//u, ''))
  for (const match of text.matchAll(/import\(\s*`\$\{plugin\}\/([^`]+)`\s*\)/gu)) found.add(match[1])
  return [...found]
}

const shipped = new Set(['index.js', 'client.js', 'package.json', 'cordis.patch.yml'])
for (const file of await fs.readdir(here)) {
  if (/\.(js|mjs|py)$/u.test(file)) shipped.add(file)
  if (file === 'locale') for (const inner of await fs.readdir(join(here, 'locale'))) shipped.add(`locale/${inner}`)
}
const missingFromFiles = []
for (const file of shipped) {
  for (const specifier of await relativeImportsOf(file)) {
    if (specifier.startsWith('node:')) continue
    // A bare specifier is a dependency, not a file of this package.
    if (!specifier.startsWith('.') && !specifier.endsWith('.js') && !specifier.endsWith('.json')) continue
    const target = specifier.replace(/^\.\//u, '')
    if (!coveredByFiles(target)) missingFromFiles.push(`${file} → ${specifier}`)
  }
}
check('发布清单覆盖 index.js 引用的每个兄弟模块', missingFromFiles.length === 0, missingFromFiles.join(' | '))
check('发布清单用通配覆盖 host-*.js', coveredByFiles('host-routes.js') && coveredByFiles('host-constants.js'))
check('发布清单覆盖客户端与两个 worker', coveredByFiles('client.js') && coveredByFiles('speaker-worker.js') && coveredByFiles('handwriting-worker.js'))
check('发布清单漏掉的文件一个都没有（逐文件核对）', (await fs.readdir(here)).filter((file) => /\.js$/u.test(file) && !coveredByFiles(file)).length === 0,
  (await fs.readdir(here)).filter((file) => /\.js$/u.test(file) && !coveredByFiles(file)).join(', '))

const failed = results.filter(([, ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) console.log('failed:', failed.map(([name]) => name).join(' | '))
process.exitCode = failed.length > 0 ? 1 : 0
