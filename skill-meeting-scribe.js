/**
 * The `meeting-scribe` skill registered by the meeting-room plugin.
 *
 * A skill is prompt text plus a workflow: here the workflow is a five-minute reminder
 * loop that keeps the meeting's points and assignments up to date while it runs, and
 * deletes itself once the recording has stopped. The skill lives in this file (instead
 * of a SKILL.md) because the browser package ships no data directory; the Host registers
 * it into `ctx.skills` at activation.
 *
 * 本插件由博尔塔拉融媒体中心媒体传播与认知重点实验室制作。
 * 制作人：杨道泉　邮箱：yangdaoquan@qq.com
 * Copyright (c) 博尔塔拉融媒体中心媒体传播与认知重点实验室
 */

/**
 * The reminder prompt. `{meetingId}` and `{title}` are replaced with this meeting's own
 * values when the reminder is created.
 *
 * Every call carries the meeting id on purpose. A conversation can hold several meetings
 * — each 开始记录 after a stopped one opens a new record — and a loop that addressed "this
 * session's meeting" kept writing into whichever meeting was newest: the previous
 * meeting's wrap-up landed in the meeting that had just started.
 */
export const SCRIBE_REMINDER_PROMPT = [
  '会议要点整理（5 分钟一轮）。本场会议 id：{meetingId}；名称：{title}。',
  '下面的每个 meeting_* 调用都带上 meetingId:"{meetingId}"：同一场对话里可能已经有了新的一场会议，不带 id 会写进别的会议。',
  '1) 先调 meeting_session {action:"status", meetingId:"{meetingId}"} 查看这场会议是否仍在录音；',
  '2) 已停止录音 → 收尾：meeting_read {meetingId:"{meetingId}", limit:400} 读全文 → meeting_write {meetingId:"{meetingId}", mode:"append"} 补写遗漏的要点与工作安排',
  '→ meeting_save_document {meetingId:"{meetingId}", kind:"summary"} 写会议小结 → schedule_delete（用这条提醒自己的 id）→ 告诉用户这一场已结束及条数；',
  '2b) 回执里出现「采集：」警告（无音频 / 绝对静音 / 有音频无文字 / 录音文件 0 字节 / 实录 0 段）→ 这是「录音在跑但什么都没录到」，比要点更重要，先用一句话告诉用户：'
    + '（a）这场会议是否已经开始了？（b）已经开始就请排查麦克风：系统静音与音量、输入设备是否选对、Windows 隐私里的麦克风权限、'
    + '是否被别的软件占用、设备的硬件静音键；改完在会议面板点「重新获取麦克风」，不必重开会议，已录部分不会丢。'
    + '（c）还没开始就说明继续等待即可。这一轮仍按原样整理已有内容，不要为了排查停下、不要收尾；若警告在下一轮消失，提一句已恢复即可；',
  '3) 仍在录音 → meeting_read {meetingId:"{meetingId}", limit:200}，只整理上次总结之后的新内容，写成要点（decision/point/risk/question）与工作安排',
  '（title 以动词开头；owner、due 只有会上明确说了才填，没说不编；quote 用原话）→ meeting_write {meetingId:"{meetingId}", mode:"append"}；',
  '4) 第一轮还要检查会议名：若为空或「类型 · 日期」占位，用前 5 分钟内容起一个 6–16 字的名称并 meeting_session {action:"create", meetingId:"{meetingId}", title:"…"} 更新；',
  '5) 用一两句话汇报本轮新增，不要重复已有要点，不要创建第二个提醒。',
].join(' ')

/** The skill body; the catalog shows `description` and loads this on demand. */
export const MEETING_SCRIBE_SKILL = {
  name: 'meeting-scribe',
  description: '用会议记录助手开会：可以不带任何参数直接开始，自动建会并开启录音；每 5 分钟整理要点与工作安排，第一轮用前 5 分钟内容补会议名称，停录后自动收尾并停止整理。',
  whenToUse: '用户调用 meeting-scribe、说「开始记录」「开会」「边开会边记要点」「每 5 分钟总结一次」，或要把讨论实时整理成要点/工作安排时。不需要用户先提供会议名称或参数。',
  source: 'runtime',
  content: `# 会议记录助手（meeting-scribe）

用这个技能主持一场会议：可以**不带任何参数**直接开始；会中每 5 分钟把新内容整理成
会议要点与工作安排，会议结束后停止。名称来不及起也没关系——第一轮整理时按前 5 分钟
的内容补上。

**每场会议有自己的会议 id。** 同一场对话里可以先后开好几场会议（停止以后再「开始记录」
就是新的一场），整理循环里的每一次读写都要带上**本场**的 \`meetingId\`，否则会写进别的会议。

## 一、开始会议（不需要问名称）

用户调用本技能、或只说一句「开始记录」「开会」「用 meeting-scribe」，就**直接开始**，
不要先追问会议名称、类型或参会人。

1. \`meeting_session {action:"status"}\`（不带 meetingId：它看的是这个会话当前的一场）
   - 已有会议：跳过第 2 步。
   - 没有会议（回执说没有会议记录）：\`meeting_session {action:"create"}\`。
     这个调用会为该会话创建会议，不传 title/kind 也可以。
   - 记下回执里的会议 id（「会议：」那一行），后面每一步都用它。
2. 用户**主动说了**类型才设置类型（晨会 \`briefing\`、复盘 \`review\`、周会 \`weekly\`、
   月会 \`monthly\`）；没说就保持空（临时会议）。\`meeting_session {action:"create", meetingId:"<本场会议 id>", kind:"…"}\`
   周期由系统推导，不要问。
   **不要**为了填名称而停下——名称留给第 5 步之后的整理循环。
3. \`meeting_session {action:"record"}\`（**不要带 meetingId**）：请求会议面板自动开始录音。
   - **界面由插件自己摆**：接到请求后，面板会照「会议记录」按钮的动作接管界面——收起左侧
     工作区、打开右侧会议记录卡片、把卡片宽度放到最大——然后才打开麦克风。你**不要**描述
     或尝试操作界面（写「我帮你点开右侧卡片」「把面板拖宽」这类话没有意义，也做不到）。
   - 这是**请求**，不是替用户开麦克风：面板会在几秒内开始，浏览器第一次会询问麦克风权限。
   - 你**不要**声称「已经开始录音」，而要说「面板会自动打开并开始；如果十几秒还没开始，
     请点面板的『开始记录』」。
   - 回执说「录音已经在进行中」：这一场正在录，不要再请求，直接开始整理循环。
   - 回执说「另一场会议正在录音」：麦克风同一时间只能给一场会议。告诉用户先到**那场会议
     所在的对话**里点「停止」，再回来开始；**不要重复请求**，也不要为还没开始的会议建提醒。
   - 回执提到「上一场的录音连接已经断开，已自动收尾」：说明之前有一场没有正常停止，
     插件已经替它收尾，照常继续即可。
4. 建一个 5 分钟循环提醒（**每场会议只建一个**）：
   - 先 \`schedule_list\`。只复用**本场会议自己的**提醒：它的 prompt 里写着本场的会议 id，
     并且 \`target.sessionId\` 就是当前会话。别的对话、别的会议的提醒不要动。
   - 没有就 \`schedule_create\`：
     - title: \`会议要点整理\`
     - every_seconds: \`300\`
     - prompt: 本技能「四、每轮做什么」的全文，开头加一行
       「本场会议 id：<id>；名称：<名称，没有就写未命名>。每次 meeting_* 调用都带上这个 meetingId」。
   - 把返回的 schedule id 记下来（收尾时按这个 id 删除，不要按标题找）。
5. 立刻做一次第 0 轮（把开场白也整理进去），所有调用带上本场会议 id。**这一轮不要改名**：
   内容太少，等第一轮。

## 二、第一轮补会议名称（约 5 分钟后）

第一轮（第一次 5 分钟提醒）除了整理要点，还要检查**本场**会议的名称：

- \`meeting_session {action:"status", meetingId:"<本场会议 id>"}\` 或 \`meeting_read\` 回执里的名称。
- 名称**为空**，或是「通用 · 日期」「晨会 · 日期」这类由类型+日期自动填的占位：
  1. 从**前 5 分钟**的实录里提炼主题：谁、讨论什么、要解决什么；
  2. 起一个 **6–16 字**的中文名称，能让人一眼认出这场会（例如「周三选题会：双十一预热」）；
  3. \`meeting_session {action:"create", meetingId:"<本场会议 id>", title:"新名称"}\`（kind 保持不变）；
  4. 汇报时加一句「已按前 5 分钟内容把会议命名为『…』，可以在面板里改」。
- 名称已经是用户起的：**不要改**，不要「优化」它。
- 用户后来自己改了名称：以用户的为准，后续不要再动。

## 三、什么时候收尾

每轮先查 \`meeting_session {action:"status", meetingId:"<本场会议 id>"}\`：

- \`录音：进行中\` → 继续整理。
- \`录音：已停止\`，且用户没有要求开新的一场 → **这一场**结束了：执行收尾（第五节），
  然后 **schedule_delete** 掉本场的提醒（按记下的 id）。
- 用户这次的消息是在开新的一场（「开始记录」「开会」）→ 回到第一节处理：**不要**把上一场的
  收尾写进新的一场，也不要删除还要用的提醒。
- 用户说「结束会议」但录音还在：提醒他去面板点停止；不要替他停麦克风。
- 用户说只是**暂停**、或说误点了停止：告诉他面板上有「继续记录」，点一下会接着同一场会议录，
  实录、要点与工作安排都还在，不必另开会议；这时不要收尾、不要删提醒，等他用「继续记录」回来。

## 四、每轮做什么（录音进行中）

0. **先看采集是否正常。** \`meeting_session {action:"status"}\` 的回执里若有「采集：」警告
   （录音文件 0 字节、实录 0 段、面板报告无音频/绝对静音/有音频无文字/识别连续失败），
   说明**录音在跑但什么都没录到**——这比补要点重要，先说这件事：
   - 先问一句「这场会议是否已经开始了？」
   - 已开始 → 请用户排查麦克风：系统静音与音量、输入设备是否选对、Windows 隐私里的
     麦克风权限、是否被别的软件占用、设备上的硬件静音键；改完在面板点「重新获取麦克风」，
     **不必重开会议**，录音文件一直在写，已录部分不会丢。
   - 还没开始 → 说明继续等待即可，不用折腾设备。
   - 只提醒一次；下一轮警告消失就说一句已恢复，不要反复唠叨。
1. \`meeting_read {meetingId:"<本场会议 id>", limit:200}\` 读实录。回执里已有「已记录的要点 / 工作安排」，
   据此避免重复。
2. 只处理**上次整理之后**的新内容（对照时间与已有要点；重复内容不要写第二次）。
3. 调 \`meeting_write {meetingId:"<本场会议 id>", mode:"append"}\`：
   - points：决定/结论 \`decision\`、关键信息 \`point\`、风险 \`risk\`、待定问题 \`question\`。
     每条一句话；\`quote\` 用原话（逐字），便于人核对。
   - tasks：工作安排，\`title\` 以动词开头（负责/跟进/整理/确认/发出…）。
     \`owner\`、\`due\` 只有会上明确说了才填；\`source\` 用分配任务的原话。
   - 不写寒暄、口头禅、没有信息量的句子；听不清或不确定的宁可不写。
4. 汇报：一两句话说清本轮新增了几条要点、几项安排；不要复述整段内容。

## 五、收尾（这一场的录音已停止）

1. \`meeting_read {meetingId:"<本场会议 id>", limit:400}\` 读完整实录，补齐遗漏的要点与工作安排
   （\`meeting_write {meetingId:"<本场会议 id>", mode:"append"}\`）。
2. \`meeting_save_document {meetingId:"<本场会议 id>", kind:"summary", title:"会议小结", markdown:"…"}\`：
   写清会议名称/类型/时间、3–6 条要点、工作安排清单（负责人 / 时间）。
3. \`schedule_delete\`：删除开场时记下的那条提醒 id。
4. 告诉用户：这一场会议已结束，共整理 n 条要点、m 项工作安排，可在面板里确认。

## 六、硬性规则

- 开始会议**不需要**用户提供名称或参数；不要因为「还没起名」而等待。
- 界面接管（收起工作区、打开并拉宽会议卡片）由插件代码完成：你只发 \`record\` 请求，
  回复里不写「点哪个按钮、拖多宽」这类操作步骤；即使你的输出被平台拦截，
  界面的接管也已经发生，不要因此判断「开始失败」。
- 名称只在第一轮补一次，且只补空名/占位名；用户起的名字永远不改。
- 要点与工作安排都是**草稿**，需要人在面板里确认；不要说「已定稿」。
- 每场会议只建一个循环提醒；每轮先 \`schedule_list\` 检查，且只认本场的那一个。
- 采集异常时**不要**自行收尾或删提醒：录音还在跑，只是没录到东西；把排查方法交给用户，
  由用户决定修设备、重开会议还是继续。
- 同一场对话里的每一场会议有自己的会议 id：整理循环里每次读写都带 \`meetingId\`；
  只有开始新的一场时的 \`status\` / \`record\` 不带。
- \`meeting_session\` 说找不到会议、\`create\` 也无法创建时：说明当前会话不能创建会议，
  请用户先在面板点「开始记录」，不要编造会议 id。
- 会议内容只留在本机；除非用户明确要求，不要外发。
`,
}

/** The tool registration text for `meeting_session`, kept beside the skill it serves. */
export const MEETING_SESSION_TOOL = {
  name: 'meeting_session',
  description: 'Create/configure this session\'s meeting, request that the panel start recording, or read whether it is still recording. Use action "create" (no arguments needed) to create or name the meeting and set its type (briefing, review, weekly, monthly, or empty for an ad-hoc meeting); action "record" leaves a start request the meeting panel picks up within seconds and opens itself for — the same take-over as the header\'s 会议记录 button (workspace rail in, meeting column open at its widest) — the microphone stays the browser\'s, so if it is blocked the panel says why, and it serves one meeting at a time, so the answer names a meeting that is still recording elsewhere; action "status" reports recording state, elapsed time, cue count, how many points/tasks are stored, and — when a recording is running but capturing nothing — a 「采集：」 warning that says whether the audio is missing, silent or just not turning into text, so the person can be asked whether the meeting has started yet and then walked through the microphone checklist. A conversation can hold several meetings (one per recording): pass the meeting id from the 会议 line to read or write one of them, and leave it out only to start the conversation\'s next meeting.',
}
