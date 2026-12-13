# 会议录音的鲁棒性设计

> dsh-meeting-room 面向「程序在运行、会议在继续、实录却是空的、用户察觉不到」这类
> **静默失败**的加固设计。与 [DESIGN.md](DESIGN.md)（会话 ↔ 会议、录音租约）、
> [FEATURES.md](FEATURES.md)（暂停、面板状态自解释）、[TESTING.md](TESTING.md)（验收清单）
> 配套：本文只谈「怎样让故障可见、可查、可恢复」。
>
> 文中的**已有**项均对照代码核验（给出符号名与文件）；**本次新增**指本轮并行落地的机制
> （客户端与宿主两侧，当前代码中均已可见）；**建议**指尚未实现、需要另排期的措施。

## 1. 问题与目标

静默失败的危险在于它**没有任何症状**：

| 用户看到的 | 实际发生的 |
| --- | --- |
| 面板在录、红点在亮、时钟在走 | 麦克风被系统静音、选错了设备，或另一个软件占着 |
| 录音文件已创建、名字正常 | 音频块一个都没到，文件只有 44 字节 WAV 头 |
| 会议正常进行、没人报错 | 音频在、识别器失败，实录永远 0 段 |
| 结束会议、点了停止、界面平静 | 「实录 0 段」这件事直到会后整理才被发现，已无法补录 |

会议是**一次性**的：说过的内容没有第二次。所以本文的目标不是「让故障不发生」，而是：

1. **故障必须可见**——录音中就能看到输入电平、看到异常提示，而不是会后看空文件；
2. **先分清两类情况**——「会议还没开始」不是故障，「已经开始却没有有效音频/文字」才是；
3. **判据不依赖前端**——面板可以关掉、页面可以刷新，宿主侧仍能独立判断这场会议是否采到了东西；
4. **修复不打断会议**——换麦克风、唤醒音频、重新识别都**不重开会议、不丢已录内容**；
5. **可诊断**——用户说不清哪里坏时，日志与状态行要能回答「有没有块、响不响、有没有文字」。

判据只有三类，加两个旁证：

```text
有块吗（blocks / lastBlockAt） → 有声音吗（peak / voiceMs） → 有文字吗（cues / textCues）
旁证：设备还在吗（micLost / audio.state）      链路还在吗（/alive 租约）
```

## 2. 本次落地的机制

### 2.1 采集健康巡检（按窗口判，时间是设置项）

`client.js` 的 `CAPTURE_HEALTH`、`captureIllness`、`windowVerdict`、`runWatchdog`：采集期间每秒看一次，
异常时按**具体原因**提示，而不是笼统说「没声音」。

| 判据 | 触发条件 | 防住的故障 |
| --- | --- | --- |
| `noBlocks` | 开始后 20 秒仍一个块都没到 | 采集链路没起来（worklet 未加载、设备不出块） |
| `stall` | 曾经有块，但 20 秒没有新块 | 采集中途卡死，页面还活着、时钟还在走 |
| `micLost` | 音轨 `onended`，或 `onmute` 持续 ≥4 秒 | 设备被拔、被别的程序抢走、被系统静音 |
| `suspended` | `AudioContext.state === 'suspended'` | 系统睡眠/锁屏把音频上下文挂起 |
| `dead` | 一个检测窗口内峰值仍低于 0.005 | 绝对静音：设备被静音、零增益、选错输入 |
| `noVoice` | 一个窗口内人声不足 300 毫秒 | 麦克风离太远、增益过低，只有底噪 |
| `noText` | 一个窗口内 ≥2 个 cue 且无一条文字 | 音频在、识别不出字（模型/输入源问题） |
| `recognizerFailed` | 连续 3 次识别请求失败 | 识别服务不可用，录音在但转写全丢 |

- 前五个**不等窗口**：`micLost`/`suspended` 立刻，`noBlocks`/`stall` 20 秒；
  后三类等一个完整的检测窗口，每个窗口独立下结论（整场累计会被开头一声爆音「糊住」）；
  窗口长度是设置项：`captureFirstSeconds`（首次检测，默认 10 秒）与 `captureWindowSeconds`（会议过程中检测，默认 20 秒）。
- 判据是**输入的实测数据**，不是会议状态：`active.life` 由每个采集块累加
  （`blocks`、`lastBlockAt`、`maxPeak`、`voiceMs`、`cues`、`textCues`、`failures`），
  块峰值由 `blockPeak` 计算——RMS 分不清「安静的房间」和「被静音的麦克风」，峰值可以。
- 暂停不误判：`captureIllness` 遇到 `active.paused` 直接返回健康。
- 计数在换设备/续录时由 `resetCaptureHealth` 从零开始，避免用上一个设备的坏数据判新设备。
- 切块/断句参数由 `applyCueSettings` 从宿主设置取回，**下一块采集立即生效**（不必重开会）；
  巡检与切块读同一份参数，不会出现「按旧参数判新采集」。

### 2.2 面板健康提示卡（先问人，再报修）

`client.js` 的 `runWatchdog` 只负责判定；提示卡把判定变成一次**两段式问答**：

1. 卡片标题「录音采集异常：<具体原因>」，第一问固定为
   「**这场会议是否已经开始了？**还没开始就先继续等待；已经开始的话，请按排查清单看一眼麦克风。」
   - 「**已经开始，帮我排查**」（`answerMeetingStarted`）→ 进入硬件排查清单；
   - 「**还没开始，继续等**」（`answerMeetingNotStarted`）→ 这一原因 10 分钟内不再追问，
      状态行保留一行可点的提醒（`quietLine` / `reopenHealth`），点它直接回到排查清单；
2. 排查清单（i18n `healthChecklist`）按顺序覆盖：系统音量与输入设备、Windows 隐私里的麦克风
   权限、是否被别的软件占用、拔插/蓝牙连接、硬件静音键、换设备。
3. 两个出口：**「重新获取麦克风」**（不重开会话）与**「继续录音（我知道原因）」**
   （`dismissHealth`，同一原因 10 分钟内不再弹，别的原因照常弹）。
4. 恢复自动撤警：一旦某个 cue 返回文字，`flush` 里清掉 `active.health` 并提示
   「已恢复：又识别到文字了，采集正常」。

同一时刻只弹一个原因；卡片带 `role: 'alert'` 与 `aria-live: 'assertive'`，
屏幕阅读器也能听到。

### 2.3 实时输入电平条

`client.js` 的 `beginCapture` 在采集块回调里维护 `active.level`（升快降慢），
`CAPTURE_HEALTH.meterMs`（250 毫秒）的计时器把宽度写到 `recorder.levelHost` 指向的 DOM 节点，
**不触发 React 重渲染**（长实录不会因为电平条每秒重绘四次）。

它防的是最朴素的一种「用户以为在录」：电平条长时间不动，用户不需要等提示卡就知道没有声音；
i18n `meterHint` 解释了「说话时应有明显起伏」。

### 2.4 设备断开即时提示 + 一键重新获取麦克风

- `client.js` 的 `watchMicTrack`：`track.onended`、`track.onmute`（持续 4 秒才算）、
  `track.onunmute` 直接写 `life.micLost`，下一轮巡检（≤2 秒）就出卡片，不等一个窗口。
- `client.js` 的 `reacquireMic`：先 `audio.resume()` 唤醒上下文，再 `getUserMedia` 取新流，
  `createMediaStreamSource` 重接连路，停旧轨、换 `active.stream/source`、重挂 `watchMicTrack`、
  `resetCaptureHealth`。**会议的写入句柄、已录 cue、计时都不动**，录音文件继续长；
  权限被拒与失败分别给出可操作文案（`healthReacquireDenied` / `healthReacquireFailed`）。
- 采集期间 `audio.onstatechange` 发现 `suspended` 会先自动 `resume()` 一次，再交给巡检判定。

### 2.5 停录时「0 段实录」的显式提示

`client.js` 的 `stop` 流程：先排空在途与待识别的 cue（最多 120 次轮询，期间显示收尾进度），
`release()` 释放麦克风、心跳与巡检计时器，再 `POST /stop` 由宿主补写 WAV 头并整场重判发言人；
回执里检查 `segments.length === 0`，为 0 时提示
`stopNoTranscript`：「这场会议没有识别到任何文字：录音文件已经保存。请检查麦克风与识别模型；
如果确实没人说话，可以忽略。」——措辞同时承认「真没人说话」这种正常情况，避免制造假警报。

### 2.6 宿主侧独立诊断（不依赖前端）

`client.js` 的 `keepCaptureAlive(meetingId, onClosed, snapshot)` 每 3 秒 `POST /alive`，
body 带上 `captureSnapshot()` 的聚合计数（`blocks`、`peak`、`voiceMs`、`cues`、`textCues`、
`failures`、`reason`）——只是**计数，不是音频也不是文字**。宿主侧（`host-routes.js` 的
`/alive`、`host-tools.js` 的 `meetingSession` 与 `captureWarnings`）据此在**面板关掉、
用户不看屏幕**时仍能回答：

- `/alive` 只收白名单字段：数值经 `numberOr` 夹成数字，`reason` 截断 24 字符后按
  `CAPTURE_REASON_TEXT` 翻译，未知字段（例如多传的文本）直接丢弃；`at` 记录报到时刻，
  超过 30 秒的旧报告不再采信（面板可能已经不在）；
- `meeting_session status` 增加一行「采集」，三种形态：
  「采集：⚠ <原因>（已录 X，峰值 Y）」（面板报了异常）、
  「采集：⚠ 已录 X，录音文件仍是 0 字节——没有收到任何音频」、
  「采集：⚠ 已录 X，实录 0 段——有音频，但没有识别出文字」；
  后两种由宿主**自己**按设置的时间判定（`captureCheckSeconds`），不依赖面板；面板报告输入正常时写「录音输入：正常（…）」；
- 已停止但没有文字时给「采集：本场没有识别到任何文字，录音文件已保存但实录为空」，
  与面板停止提示同口径；
- 有警告时统一附一句「确认这场会议是否已经开始；若已开始请排查麦克风，修好后点
  『重新获取麦克风』，不必重开会议；录音文件一直在保存，已录部分不会丢」。

它防的是最坏的一种情况：前端坏了或面板没开，用户和 Agent 都以为「在录」。
宿主判据仍是 `captureIsLive`（`host-sessions.js`）+ 采集计数，与 `CAPTURE_LEASE_MS`（15 秒）
一致：没有报到的录音本来就会被 `detachCapture` 收尾，现在只是把**为什么**说出来；
`captureHealth` 只在内存里（`/start` 接管、`/resume` 续录都会清掉），不写入会议记录。

### 2.7 5 分钟整理循环转达采集异常

`skill-meeting-scribe.js` 的 `SCRIBE_REMINDER_PROMPT`（第 2b 条）与 `MEETING_SCRIBE_SKILL`
（第四节第 0 条）在每轮 `meeting_session {action:"status"}` 之后增加一步：回执出现「采集：」警告
（无音频 / 绝对静音 / 有音频无文字 / 录音文件 0 字节 / 实录 0 段）时，先转达这件事——
先问「这场会议是否已经开始了？」；已开始就给排查清单并指向「重新获取麦克风」，
说明**不必重开会议、已录部分不会丢**；还没开始就说明继续等待；只提醒一次，警告消失后
提一句已恢复即可。技能第六节的硬性规则同时写明：采集异常时**不要**自行收尾、不要删提醒，
由用户决定修设备、重开会议还是继续。

## 3. 举一反三：分层措施清单

图例：**现状** = 已有（已核验，给符号/文件）· 本次新增 · 建议；
**优先级** = P0 立即 / P1 近期 / P2 以后；**代价** = 小 / 中 / 大。

### 3.1 采集与设备

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| A1 | 统计采集块数与最后到达时刻，20 秒无块判为断开 | 采集链路没起来/中途卡死，页面正常 | 本次新增（`CAPTURE_HEALTH.stallMs`、`captureIllness`） | P0 | 小 |
| A2 | 用块峰值判「绝对静音」，阈值 0.005 | 设备被静音、零增益、选错输入，仍显示在录 | 本次新增（`blockPeak`、`deadPeak`） | P0 | 小 |
| A3 | 用窗口内人声时长判「听不到人声」，一个检测窗口里 ≥300 毫秒 | 麦克风离太远、增益过低，只有底噪 | 本次新增（`voiceMs`、`minVoiceMs`） | P0 | 小 |
| A4 | 检测 `AudioContext` 挂起并先自动 `resume()` | 系统睡眠/锁屏后音频上下文不再出块 | 本次新增（`beginCapture` 的 `audio.onstatechange`） | P0 | 小 |
| A5 | 监听音轨 `ended`/`mute`（持续 ≥4 秒）/`unmute` | 拔设备、被其他程序抢麦、系统静音 | 本次新增（`watchMicTrack`） | P0 | 小 |
| A6 | 一键重新获取麦克风，不重开会议、不丢已录内容 | 换设备/恢复后只能重开一场，前半场作废 | 本次新增（`reacquireMic`） | P0 | 中 |
| A7 | 实时输入电平条（250 毫秒刷新，写 DOM 不重渲染） | 用户没有任何可见证据证明麦克风在工作 | 本次新增（`active.level`、`recorder.levelHost`、`meterMs`） | P0 | 小 |
| A8 | 麦克风约束（回声消除/降噪）与采样率回退 + 盒式重采样 | 设备不支持 16 kHz 时整场采不到或音质崩 | 已有（`beginCapture` 的 `getUserMedia` 约束、`toPcm16`） | P1 | 小 |
| A9 | 暂停即关音轨、丢弃缓冲、10 分钟提醒 | 暂停期间仍采音（隐私）、忘记恢复 | 已有（`togglePause`、`pauseLongHint`） | P1 | 小 |
| A10 | 记住上次输入设备，`devicechange` 时提示或自动重取 | 默认设备是显示器/虚拟声卡，每次开会都要手动找 | 建议 | P1 | 中 |

### 3.2 音频落盘与本地存储

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| B1 | `/start` 先建 WAV 并写 44 字节头，停止时补写长度 | 停止后文件不可播放、时长错误 | 已有（`host-routes.js` 的 `/start`；`host-helpers.js` 的 `wavHeader`） | P0 | 小 |
| B2 | 音频**先按绝对偏移落盘**，再做识别 | 识别失败赔掉整段录音 | 已有（`/chunk` 的 `write` 与 `audioBytes`） | P0 | 小 |
| B3 | 结束/断连时统一补头、关句柄、释放句柄 | 半截文件、永远开着的写入句柄 | 已有（`host-tools.js` 的 `finalizeRecording`、`detachCapture`） | P0 | 小 |
| B4 | 继续记录按 `WAV_HEADER_BYTES + audioBytes` 续写 | 续录覆盖 WAV 头，前半场损坏 | 已有（`/chunk`；smoke 检查「继续时的音频追加在原文件末尾」） | P1 | 小 |
| B5 | 句柄已关时 `/chunk` 返回 409，面板据此停采 | 录进一个没人写的文件 | 已有（`/chunk` 409；`flush` 的 `failure.status === 409` → `endedRemotely`） | P0 | 小 |
| B6 | 空录音删文件、空会议不写 JSON | 磁盘堆空记录，历史里出现空会议 | 已有（`detachCapture` 的 `silent` 分支；`meetingIsEmpty`） | P1 | 小 |
| B7 | 5 秒周期落盘、只写变化、单条序列化失败不中断其余 | 崩溃丢要点/任务；一条坏记录拖垮全部 | 已有（`index.js` 的 `flushTimer`、`flushMeetings`/`flushOnce`） | P1 | 小 |
| B8 | 保存回执如实：`/flush` 有失败返回 500 与明细 | 面板说「已保存」而实际没写盘 | 已有（`/flush` 的 `saved/written/failed`） | P1 | 小 |
| B9 | 临时文件 + `rename` 原子落盘，写前检查可用空间 | 断电/盘满产生 0 字节 JSON，重启后读不出 | 建议 | P1 | 中 |
| B10 | 录音文件名唯一（同一秒第二场加 `-2`、`-3` 后缀） | 同一秒开两场：后一场覆盖前一场录音，先交还的空会议还会删掉另一场的文件 | 本次新增（`host-routes.js` 的 `uniqueAudioName`；smoke 检查「同一秒内开两场会议，录音文件名不撞车」） | P0 | 小 |

### 3.3 识别链路

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| C1 | 识别服务缺失/未准备时抛可操作中文错误，并把「未就绪」回传给面板 | 用户以为在录，实际一条都识别不了 | 已有（`appendChunk` 的「语音模型尚未下载」；`flush` 置 `speech.ready=false`） | P0 | 小 |
| C2 | 连续 3 次识别失败升级为可见故障 | 识别服务挂掉，会议静默变成纯录音 | 本次新增（`life.failures`、`maxFailures`、`recognizerFailed`） | P0 | 小 |
| C3 | 「有音频无文字」判据：≥3 个 cue 全空 | 音频在、字出不来（模型/输入源问题） | 本次新增（`life.cues`/`textCues`、`minEmptyCues`） | P0 | 小 |
| C4 | 云端识别默认关闭、显式同意才外发，失败回退本地并说明 | 静默外发音频；或云挂掉后以为识别正常 | 已有（`host-providers.js` 的 `cloudTranscribe`/`cloudState`、`FAILURES_BEFORE_FALLBACK`；`flush` 的 cloud 分支） | P0 | 小 |
| C5 | 错误与日志中的密钥统一 `redact`，`/cloud` 不回显密钥 | 密钥进日志/界面/安装包 | 已有（`redact`；smoke 检查「不回声密钥」「包里搜不到密钥」） | P1 | 小 |
| C6 | 纠正与数字规范化**旁存**，不覆盖识别原文 | 规则改错后无法回退、无法审计 | 已有（`appendChunk` 的 `revised`/`normalised`；`host-text.js` 的 `normalizeText`） | P1 | 小 |
| C7 | 长 cue 按句切分、被停顿截断的句子并回 | 一行十秒，纪要不可读 | 已有（`splitCueIntoSentences`、`mergeContinuation`） | P2 | 中 |
| C8 | 停止时从整场录音重判发言人，失败不影响文字 | 工人晚到/崩溃导致前后半场标签断裂 | 已有（`finalizeRecording` 的 `relabelFromRecording`、`relabelSpeakers`、`voiceCentroids`） | P2 | 中 |
| C9 | 单个空文本 cue 的重试与「这段没听清」标记 | 偶发空结果被当成会议没人说话 | 建议 | P1 | 中 |
| C10 | 语音识别服务缺失时先诊断再准备：组件是否启用、组件行是否加载、profile 里是否有旧版本副本；原因显示在面板上并写入 `speech.log` | 「准备中…」之后无声地回到「未开始」，用户以为是模型没下载（实际是服务没加载） | preview.10 新增（`speechDiagnosis`、`prepareSpeech`、面板 `speechFailureText`；smoke 7f-2 段；复现台 `speechstuck`） | P0 | 小 |
| C11 | 准备被接受却没有进展时再发起一次；未就绪时定期重读；开始录音的意图按对话保留 30 分钟 | 服务稍后才加载 / 面板关闭后模型下载完却不开始 | preview.10 新增（面板 `rearmed`、每 5 秒重读、`recorder.pendingStart`；复现台 `speechlate`） | P1 | 小 |
| C12 | 模型下载有超时（发言人 180 秒、手写 300 秒）；发言人准备失败后重新打开面板再试一次 | 连接被挡住时无限挂着；一次网络故障让发言人识别整个进程内都不可用 | preview.10 新增（`AbortSignal.timeout`、面板 `armed < 2`） | P1 | 小 |
| C13 | 插件自己声明的依赖缺失时，在动笔之前说明缺什么、为什么、在哪个目录执行什么命令，并停用识别按钮；说明里有「安装缺少的组件」按钮，用启动器的 pnpm 在插件目录里执行固定的 install，装完向宿主复查 | 目录链接安装时依赖没有装，唯一的迹象是写完字点识别后一句英文的找不到模块 | preview.10 新增（`handwritingDependencyProblem`、`pinyinDependencyProblem`、`startDependencyInstall`、面板 `DependencyInstallButton` / `DependencyFix`；复现台 `inkmissing`） | P1 | 小 |

### 3.4 会话与会议状态

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| D1 | 一会话一会议（幂等），会议 id 不靠毫秒时间戳 | 重启/扫表时同 id 互相覆盖 | 已有（`ensureMeetingForSession`、`newMeetingId`） | P1 | 小 |
| D2 | 「在录音」= 写入句柄 + 15 秒租约报到 | 采集消失后永远回报「录音：进行中」，后续开始被拒 | 已有（`captureIsLive`、`CAPTURE_LEASE_MS`、`/alive`） | P0 | 中 |
| D3 | 采集消失时宿主替它收尾（巡检兜底 + 面板轮询） | 页面刷新/关面板留下幽灵录音 | 已有（`detachCapture`、`settleStaleCaptures`；`index.js` 5 秒巡检、`/current`、`/pending`） | P0 | 中 |
| D4 | 麦克风同一时间只给一场会议，占用时指名拒绝 | 两场会议互相偷麦克风，两边都录空 | 已有（`meetingSession` 的 `liveCaptures()`、`anotherMeetingRecording`） | P1 | 小 |
| D5 | 空且未落盘的会议随会话回收 | 磁盘与历史里堆积空会议 | 已有（`reapMeetingForSession`、`meetingIsEmpty`） | P1 | 小 |
| D6 | 同会话多场会议，读写显式带 `meetingId` | 上一场收尾写进刚开的新一场 | 已有（`meetingForSession`；`SCRIBE_REMINDER_PROMPT` 强制带 id） | P1 | 小 |
| D7 | 停止后「继续记录」复用同一场、音频续写 | 误点停止就另开一场空会议 | 已有（`/resume`、前端 `resume`） | P1 | 小 |

### 3.5 时钟与休眠

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| E1 | 已录时长按实际采集样本计时，不按墙钟 | 暂停、卡顿、后台被算进会议时长 | 已有（`beginCapture` 的 `captured` 与 `ticker`） | P1 | 小 |
| E2 | 会议 period 由 `startedAt` 派生，改类型即重算 | 跨午夜/跨周的会进错桶，跨会查询漏掉 | 已有（`periodOf`；`/kind` 与 `/start` 都重算） | P1 | 小 |
| E3 | 长暂停 10 分钟提醒，但不自动停止 | 会议被忘在暂停态，整场没录 | 已有（`pauseLongHint`） | P1 | 小 |
| E4 | 系统睡眠/唤醒后主动复检并重取麦克风 | 唤醒后 WebAudio 静默不恢复，后半场全空 | 建议 | P0 | 中 |
| E5 | 巡检使用单调时钟（`performance.now`）并处理系统时间跳变 | 改时间/对时导致检测窗口的时长错乱 | 建议 | P1 | 小 |
| E6 | 跨天会议在标题/周期上显式提示「已跨日」 | 长会归到错误日期，次日复盘查不到 | 建议 | P2 | 小 |

### 3.6 权限与隐私

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| F1 | 只接受同源请求（`403 untrusted origin`） | 任意网页借用本地端口读写会议 | 已有（`host-routes.js` 的 `sameOrigin`） | P0 | 小 |
| F2 | 云端识别默认关闭，显式同意才外发 | 音频被静默上传 | 已有（`host-providers.js` 的 `consent`、`cloudStatus`；DESIGN §3.2） | P0 | 小 |
| F3 | 录音与转写只落本机 `$DSH_HOME/meeting-room`，不上云 | 会议内容随账号迁移/外泄 | 已有（`host-persistence.js` 的 `meetingStoreDirectory`；DESIGN §3.2） | P0 | 小 |
| F4 | 回给面板的 cue 去掉 `pcm` 与 `embedding` | 浏览器侧拿着声纹向量或原始音频 | 已有（`publicSegments`） | P1 | 小 |
| F5 | 历史会议只读查看，写入入口全部拦截 | 看历史时误写进别的会议 | 已有（`viewing`/`viewedRef` 分支；FEATURES §5.4） | P1 | 中 |
| F6 | 下载/导出/打包的路径穿越与危险文件名拦截 | 任意文件读取 | 已有（`isSafeArtifactName`；smoke 的「目录穿越被拒」） | P1 | 小 |
| F7 | 录音中/暂停中的系统级可见提示（托盘或标题） | 用户切走后不知道还在录/已暂停 | 建议 | P2 | 中 |

### 3.7 可观测与诊断

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| G1 | 面板健康提示卡（两段式问答 + 清单 + 重取 + 抑制） | 用户面对空实录不知道从哪查 | 本次新增（`runWatchdog`、`answerMeetingStarted`、`answerMeetingNotStarted`、`dismissHealth`、`healthCard`） | P0 | 中 |
| G2 | 心跳携带聚合采集计数，宿主可判活 | 面板不在屏幕前时无人知道采集是否正常 | 本次新增（`keepCaptureAlive` 的 `snapshot`、`captureSnapshot`；`/alive`） | P0 | 中 |
| G3 | `meeting_session status` 增加「采集」行 | Agent 与用户从对话里就能看出异常 | 本次新增（`meetingSession`、`captureWarnings`、`CAPTURE_REASON_TEXT`） | P0 | 小 |
| G4 | 宿主侧实录 0 段 / 录音 0 字节告警（按设置的时间，不依赖面板） | 前端坏了也不至于无人察觉 | 本次新增（`/alive` 白名单计数、`captureWarnings`） | P0 | 小 |
| G5 | 5 分钟整理循环转达采集异常 | 异常只出现在角落提示里，被忽略 | 本次新增（`SCRIBE_REMINDER_PROMPT`、`MEETING_SCRIBE_SKILL`） | P1 | 小 |
| G6 | 关键路径结构化日志（收尾、恢复、扫表、落盘失败） | 事后无法复盘「哪一步没执行」 | 已有（`ctx.logger` 调用：`index.js`、`host-tools.js`、`host-persistence.js`） | P1 | 小 |
| G7 | `/version` 报插件版本、`/list` 列出录音与产物 | 现场说不清装的是哪个版本、文件在不在 | 已有（`/version`、`/list`） | P2 | 小 |
| G8 | 一键诊断包（版本 + 采集计数 + 最近错误，不含音频与正文） | 用户描述不清，排障靠猜 | 建议 | P2 | 中 |

### 3.8 恢复与降级

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| H1 | 启动恢复时归一化字段，坏记录不拖垮整库 | 一条坏 JSON 导致所有会议读不回 | 已有（`host-persistence.js` 的 `restoreMeetings`） | P1 | 中 |
| H2 | 页面刷新/关闭时用 `pagehide` + `keepalive` 交还录音 | 刷新后宿主永远在等一个不存在的采集 | 已有（`/release`；client `pagehide`） | P0 | 中 |
| H3 | 云端连续失败自动回退本地并说明原因 | 云挂掉后整场没有文字 | 已有（`cloudTranscribe` 的回退计数与消息） | P1 | 小 |
| H4 | 发言人工人异常退出有限次重启 | 工人崩一次，全场不再标发言人 | 已有（`host-speaker.js` 的 `SPEAKER_WORKER_RESTARTS`） | P2 | 小 |
| H5 | 停止路径幂等（用户停止/会话销毁/强制归档同一入口） | 重复停止、归档后重复收尾 | 已有（`finalizeRecording`；`session/disposed`、`workspace/session-stop`） | P1 | 中 |
| H6 | 采集已被宿主关闭（409）时本地立即停采并显示已停止 | 录进没人写的文件，界面还说在录 | 已有（`flush` 的 409 分支 + `release`） | P0 | 小 |
| H7 | 识别整体不可用时降级为「只录音、不转写」并明确告知 | 用户以为会议有实录，其实只有 WAV | 建议 | P1 | 中 |
| H8 | 进程崩溃后用 WAV 反推时长，提供补录入口 | 崩溃后这场会议无法继续 | 建议 | P2 | 中 |

### 3.9 长时运行

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| I1 | 历史会议永不自动删除，清理由人决定 | 长跑后历史被后台任务悄悄清掉 | 已有（DESIGN §4 的保留规则；`restoreMeetings` 只增不删） | P1 | 小 |
| I2 | 停止后释放每条 cue 的声纹向量，只留质心 | 长会议把整场向量常驻内存 | 已有（`finalizeRecording` 的 `delete segment.embedding`、`voiceCentroids`） | P1 | 小 |
| I3 | 最近音频只保留 3 秒上下文 | 长会议里 `recentPcm` 无限增长 | 已有（`/chunk` 的 `recentPcm` 截断） | P2 | 小 |
| I4 | 读取 cue 有条数上限（默认 400，最大 4000） | 一次工具调用把整场长会灌进上下文 | 已有（`meeting_read` 的 limit 夹紧、`DEFAULT_CUE_LIMIT`/`MAX_CUE_LIMIT`） | P1 | 小 |
| I5 | 暂停不留时间轴空洞，WAV 为实际声音的连续拼接 | 长会议导出后时间轴整体错位 | 已有（`togglePause`、`captured` 计时、`shouldFlush`） | P1 | 小 |
| I6 | 给 `segments` 设内存上限或分段落盘 | 三小时会议 cue 数无上限，内存单调增长 | 建议 | P1 | 中 |
| I7 | 磁盘占用预算与清理入口（录音/产物/历史） | 录音只增不减，最终写不进去 | 建议 | P2 | 中 |

### 3.10 用户提示与交互

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| J1 | 停录时 `segments` 为 0 给出显式提示 | 会后才发现整场空，已无法补录 | 本次新增（`client.js` 的 `stopNoTranscript`） | P0 | 小 |
| J2 | 健康卡两段式：先问「是否已开始」，再进硬件清单 | 把「会还没开始」误报成硬件故障，反复骚扰 | 本次新增（`healthAsk`/`healthChecklist`/`answerMeetingStarted`） | P0 | 中 |
| J3 | 同一原因 10 分钟内只提示一次，别的原因照常 | 「继续录音」后提示反复弹，用户关不掉 | 本次新增（`dismissHealth` 的 `healthSuppressed`） | P1 | 小 |
| J4 | 恢复正常后自动撤下警告并确认「已恢复」 | 故障已消失，警告还挂着吓人 | 本次新增（`flush` 的 `healthRecovered` 分支） | P1 | 小 |
| J5 | 停止需二次确认，并提供「继续记录」 | 误点停止直接结束会议 | 已有（`STOP_ARM_DELAY_MS`、`stopArmed`；`/resume`） | P1 | 小 |
| J6 | 收尾进度（按钮下方 + 角落同时显示） | 长会停止时像卡死，用户重复点击 | 已有（`finishing`；smoke 检查 `stopFinishing`） | P1 | 小 |
| J7 | 状态行、toast、提示卡都有 `aria-live`/`role` | 读屏用户完全感知不到状态变化 | 已有（`role: 'status'`、`aria-live`；健康卡 `role: 'alert'`） | P1 | 小 |
| J8 | 系统通知（会议 5 分钟无文字时） | 用户不在面板前，看不到角落提示 | 建议 | P2 | 中 |

### 3.11 测试与发布

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| K1 | 冒烟覆盖租约、断连收尾、交还、续写与 WAV 头 | 「停止后开不了新会」这类回归悄悄回来 | 已有（`smoke.mjs` 7f-2 段与续写检查） | P0 | 小 |
| K2 | 录音链路复现台（happy/micfail/reload/switchaway） | 只在真机上才能发现的两半状态错位 | 已有（`tools/capture-harness.mjs`） | P0 | 中 |
| K3 | 发布清单按依赖图核对 `files` 覆盖 | 发出去的包缺 `host-*.js`，用户端直接不工作 | 已有（`smoke.mjs` 第 0 节） | P0 | 小 |
| K4 | 新增 silent / norec 两个场景（绝对静音、有音频无文字），用「只改源码里的一处常量」加速 | 静默失败无法在无麦克风环境复现 | 本次新增（`tools/capture-harness.mjs` 的 `healthWindowMs`、`silent`、`norec`；6 个场景全过） | P0 | 中 |
| K5 | 冒烟增加巡检、心跳白名单、status 采集行、0 段/0 字节、不落盘、交还后无残留、文件名唯一与技能转达的检查点 | 巡检逻辑被后续重构改没了也没人发现 | 本次新增（`smoke.mjs` 7f-3 段 10 项 + 3 项静态守卫）；`captureIllness` 的纯函数用例仍建议补（见 §5.3 第 9 条） | P0 | 小 |
| K6 | 手工清单补平台故障注入（静音、拔麦、蓝牙、远程桌面） | 各平台特有故障只在用户现场出现 | 建议（见 §5.4） | P1 | 小 |

### 3.12 平台环境（Windows/蓝牙/USB/远程桌面）

| 编号 | 措施 | 防住什么故障 | 现状 | 优先级 | 代价 |
| --- | --- | --- | --- | --- | --- |
| L1 | 采集 Worklet 用 Blob URL 内联，客户端不依赖外部资源 | 发布包丢资源导致整条采集链无声 | 已有（`WORKLET_SOURCE`、`beginCapture` 的 `addModule`） | P1 | 小 |
| L2 | `getUserMedia` 错误名映射为可操作中文（权限/无设备/其他） | 用户只看到英文错误名，不知道该改哪个设置 | 已有（`beginCapture` 的 `NotAllowedError`/`NotFoundError` 分支） | P1 | 小 |
| L3 | Windows 专用分支（资源管理器定位文件） | 产物只给路径，用户找不到文件 | 已有（`/reveal` 的 `process.platform === 'win32'`） | P2 | 小 |
| L4 | 无输入设备/远程桌面场景直接说「本机没有可用麦克风」 | 远程桌面里默认没有音频输入，报错含混 | 建议 | P0 | 小 |
| L5 | 蓝牙耳机切到 HFP/被系统切走时自动重取麦克风 | 蓝牙耳机连着却没有输入，实录为空 | 建议 | P1 | 中 |
| L6 | 标签页切后台被浏览器节流时放宽租约或改用 Worker 计时 | 后台标签里心跳变慢，被宿主误判断连 | 建议 | P1 | 中 |

## 4. 优先级路线图

### P0 立即做（静默失败的主链路）

1. 巡检 + 提示卡 + 电平条 + 设备断开重取 + 0 段提示（`client.js`：`CAPTURE_HEALTH`、
   `captureIllness`、`runWatchdog`、`reacquireMic`、`watchMicTrack`、`stopNoTranscript`）；
2. 宿主独立诊断：`/alive` 健康字段、`meeting_session status` 的「采集」行、0 段/0 字节告警；
3. 整理循环转达（`SCRIBE_REMINDER_PROMPT`、`MEETING_SCRIBE_SKILL`）；
4. `capture-harness.mjs` 的 `silent`、`norec` 场景与 `smoke.mjs` 巡检检查点；
5. 无输入设备/远程桌面的显式识别（L4）与提示卡清单里的系统静音项。

### P1 近期（把偶发变可预期）

- 系统睡眠/唤醒后复检与重取（E4）、蓝牙/USB 设备切换重取（A10、L5）；
- 单条空文本重试与「没听清」标记（C9）、只录音降级模式（H7）；
- 原子落盘与写前空间检查（B9）、`segments` 内存上限（I6）；
- `devicechange` 与记住输入设备、后台标签节流处理（L6）；
- 手工清单的平台故障注入（K6）。

### P2 以后（成本换体验）

- 一键诊断包（G8）、系统级通知与录音指示（F7、J8）；
- 崩溃后从 WAV 恢复时长与补录（H8）、磁盘预算与清理入口（I7）；
- 单调时钟与跨天会议标注（E5、E6）、CI 跑冒烟与复现台。

## 5. 验收与测试建议

### 5.1 巡检状态机

采集健康巡检是一个小状态机，验收按状态断言，不要只断言「出现了一行字」：

| 状态 | 进入条件 | 离开条件 |
| --- | --- | --- |
| `healthy` | 采集开始，`life` 清零 | 任一判据成立 |
| `ask` | `captureIllness` 返回原因 | 用户答「已开始」→ `checklist`；答「还没开始」→ 重新计时 |
| `checklist` | 用户答「已开始」 | 「重新获取麦克风」→ `healthy`；「继续录音」→ 该原因抑制 10 分钟 |
| `paused` | `active.paused === true` | 恢复采集 |
| `stopped` | 停止/收尾 | 会议结束 |

纯函数测试（`captureIllness(active, now)` 可直接断言，不需要浏览器）：

1. `blocks === 0` 且未过 20 秒 → `null`；过 20 秒 → `{ reason: 'noBlocks', urgent: true }`；
2. 有块但 `now - lastBlockAt > 20 秒` → `stall`；
3. 一个窗口内 `windowPeak = 0` → `dead`；`windowPeak = 0.2` 但 `windowVoiceMs` 不足 300 毫秒 → `noVoice`（非紧急）；
4. 窗口内 `windowCues = 2`、`windowTextCues = 0` → `noText`；
5. `failures = 3` → `recognizerFailed`（不需要等窗口）；
6. `paused = true`、`stopping = true`、`life` 不存在 → 一律 `null`；
7. `micLost`、`audio.state === 'suspended'` 立即返回对应原因。

### 5.2 `tools/capture-harness.mjs` 场景（已落地）

复现台原有 `happy`、`micfail`、`reload`、`switchaway`，preview.9 新增两个，preview.10 再新增两个，
默认场景列表已扩到 9 个（全部通过）。加速方式不是加测试钩子，而是**只在加载时改一处常量**：场景把 `client.js` 源码里的
`firstCheckMs: 2 * 60 * 1000` 换成 `1.2 秒` 再交给 `new Function`，判据、提示卡、恢复路径全都是
真实逻辑，只有「等多久」被缩短。

- **`speechstuck`（语音识别服务没有加载）**：宿主的 `speechToText` 设为不存在，替身的插件管理器
  报告「语音输入组件已启用、组件行没有加载」，临时 profile 里放一份 `0.2.0-rc.2` 的旧副本。
  断言：请求开始后不会开始录音；面板文本包含两个版本号与「出错」（原因没有被帮助文字挡住）；
  插件管理器的启用次数为 0（不再重复启用）；`speech.log` 里有 `service-missing` 与 `stale-copy`。
- **`speechlate`（语音输入组件没启用）**：替身的 `setBundleEnabled` 在 3 秒后才让服务出现。
  断言：只启用一次；录音自动开始并正常收尾。
- **`inkmissing`（插件自己声明的依赖没有装）**：挂载真实的会议面板并点开「手写笔记」，
  宿主的 `/handwriting` 如实报出缺失的组件。断言：面板显示「手写识别暂时用不了」、
  修复命令 `pnpm install` 与进入插件目录的一行、拼音组件也缺失的一句说明，
  「识别为文字」按钮停用。jsdom 没有 2D canvas，复现台为画布补了一个空实现的 `getContext`。
- **`silent`（有块但绝对静音）**：正常开录，假节点每 200 毫秒推 12 个零块（`Float32Array(2048)`）。
  断言：出现「录音采集异常」→ 标题含「绝对静音」→ 先问「这场会议是否已经开始了」→ 点
  「已经开始，帮我排查」出现排查清单（找「声音设置」）→ 点「重新获取麦克风」时 `getUserMedia`
  真的被再调一次，且**同一场会议仍在录**（`recordingFor(session) === meeting`）→ 之后喂正常语音，
  提示卡自动撤下 → 停止后正常收尾。
- **`norec`（有音频、识别不出文字）**：假识别器改成返回空文本（`speechReturnsNothing`），
  假节点持续推有声块。断言：出现「录音采集异常」→ 标题含「识别不出任何文字」→ 恢复出文本后
  提示卡自动撤下。
- **仍建议补**：`noblock`（一次都不推块 → `noBlocks` 与宿主「录音文件仍是 0 字节」）、
  `suspended`（假 `AudioContext` 初始 `state = 'suspended'` → 自动 `resume()` 与提示文案）、
  `miclost`（触发假音轨的 `onended`）、以及「停止后回执 `segments` 为 0 → `stopNoTranscript`」。

### 5.3 `smoke.mjs` 新检查点

冒烟已有源码断言的传统（读 `client.js`/`host-routes.js` 文本），照此增加。

**本轮已落地（`smoke.mjs` 7f-3「采集健康」段，可直接照此扩展）：**

1. 面板巡检与提问卡：`CAPTURE_HEALTH`、`function captureIllness`、`function blockPeak`、
   `healthAsk`、`healthNotYet`、`healthDead`、`healthNoText`；
2. 设备与重取：`const reacquireMic`、`resetCaptureHealth`；
3. 心跳与恢复：`function captureSnapshot`、`recorder.levelHost`、`healthRecovered`；
4. 技能转达：`MEETING_SCRIBE_SKILL.content` 含「采集：」与「重新获取麦克风」，
   `SCRIBE_REMINDER_PROMPT` 含「采集：」；
5. 宿主白名单：`/alive` 后 `captureHealth` 只留数值计数与 `reason`/`at`，多传字段丢弃，
   非法值夹成数字、未知原因清空；
6. 宿主独立判断：删掉 `captureHealth` 并把 `startedAt` 前移到设置的时间之后，
   status 分别报「0 字节」与「实录 0 段」，停止后报「本场没有识别到任何文字」；
7. **诊断不落盘**：`persistence.recordOf(meeting)` 不含 `captureHealth`（`recordOf` 已把它与
   `captureSeenAt`/`captureLease` 一起剔除，重启后不会恢复一层瞬时状态）；
8. **关闭时序**：`/release` 之后同一会话的 status 回到「还没有会议记录」，不残留采集警告；
9. **文件名唯一**：同一秒内开两场，`audioName` 不同（`uniqueAudioName`）；
10. **文案定点断言**：`meterHint`、`stopNoTranscript`、`healthChecklist`、`healthReacquire`、
    `healthAsk`、`healthRecovered`、`healthDead`、`healthNoText` 在中英两本字典里都存在。

**仍建议补的检查点：**

11. **纯函数快照**：给 `captureIllness` 一组假 `active`（见 §5.1 的 7 条），断言 reason/urgent——
    比只断言源码里出现过字符串更能挡住阈值被改坏。这需要把 `captureIllness` 单独导出成可测函数
    （目前它在客户端工厂闭包里），是本轮唯一没有单测的判据；
12. **静音阈值的回归**：真实麦克风的底噪因设备而异（0.002～0.01 量级），建议拿几台真机的
    WAV 离线跑一遍 `blockPeak`，确认 `deadPeak = 0.005` 不会把「安静的房间」判成「死麦」。

### 5.4 手工清单（现场故障注入）

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 系统静音 | Windows 音量合成器把应用静音 | 电平条贴底；约 10 秒（默认首次检测）出「绝对静音」与排查清单第 1 条 |
| 选错设备 | 把默认输入改成显示器麦克风 | 同上；点「重新获取麦克风」后恢复 |
| 拔 USB 麦克风 | 录音中拔掉 | ≤5 秒出「麦克风已断开」；插回后点重取即恢复，录音文件连续 |
| 蓝牙耳机 | 录音中切到耳机/切走 | 提示断开或无人声；重取后恢复 |
| 权限收回 | 系统设置关掉麦克风权限后重取 | 明确提示去系统设置授权，不说「未知错误」 |
| 远程桌面 | 在 RDP 会话里开会 | 直接说明「没有可用输入设备」，不假装在录 |
| 锁屏/睡眠 | 录音中锁屏 3 分钟再唤醒 | 唤醒后自动恢复采集，或给出「音频被系统挂起」 |
| 后台标签 | 录音中切到别的标签 10 分钟 | 租约不断、录音不断、回来后实录完整 |

## 6. 取舍与不做的事

- **不自动重开会议**：麦克风坏了，自动重开只会多一场空会议并让用户以为在录。
  正确动作是提示 + 一键重取（`reacquireMic`），会议本身不换。
- **不自动替用户停录**：空实录也可能只是「会上没人说话」。停止是人的决定；
  系统只提示（`stopNoTranscript`）。
- **不自动切换输入设备**：换设备涉及权限与用户偏好，只给按钮，不猜。
- **不做云端回传/远程诊断**：会议录音、转写、采集计数都不上云（DESIGN §3.2）。
  诊断信息只在 `$DSH_HOME` 本地与面板里。
- **不做系统级音频钩子（WASAPI loopback/虚拟声卡）**：麦克风权限与隐私边界由浏览器与
  操作系统决定，插件不绕过；只把「读不到声音」如实报出来。
- **不在录音链路上做增益/降噪归一化**：会改变声纹特征并破坏发言人识别，
  采样与识别必须看到设备原样输出。
- **不把「无文字」当错误终止会议**：识别器失败时录音仍在写，终止只会丢掉能救的音频。
- **不依赖浏览器权限弹窗当提示**：弹窗可能被用户长期忽略或已被永久拒绝，
  所以巡检与电平条必须自己可见。
- **不做自动重试整场识别**：单条空结果可重试（C9），整场重跑会放大成本且对
  「真没人说话」无意义；整场重判只用于发言人（C8）。
