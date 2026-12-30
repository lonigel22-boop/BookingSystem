/* ============================================================
 * KSST_Belt · 呼吸检测采集页 v3
 *
 * 使用流程（v3 重做）：
 *   ① 蓝牙连接
 *   ② 腰带平放桌面 → 点「归零」冻结空载零点 TARE0
 *   ③ 系到腰上 → 点「就绪」即把当前值归零为基线 R0（不校验 1kg 预紧）
 *   ④ 选模式（5 种）→ 点击即开始；可额外勾选「采样模式」
 *
 * 五种模式：歌唱状态(不判定) / 缓吸缓呼 / 急吸缓呼 / 缓吸急呼 / 急吸急呼
 * 采样模式 = 纯记录（不判定、不染色、CSV 标 purpose=sample，给系统做基准）
 * 监测模式 = 用基准 + TH 判定，逐段染色标出不标准的吸/呼段
 *
 * v3.1 多段采样：采样录制中直接点另一张模式卡片 = 开新段，不中断、不清空。
 * 每一帧固化当时的 mode / purpose / subject / trial / seg_id / seg_start_ms / seg_t_s，
 * 导出一份 CSV 即可按 seg_id + mode 分组，不用手动拆表。
 *
 * ★ 当前链路：固件 320 SPS，每 120ms 发 1 帧 38 点（172B，8.33 notify/秒）；
 *   手机 2:1 抽取成 158.3 点/秒入库 / 判定 / CSV / 绘图。
 *   时间轴由帧序号精确重建，不用 Date.now()（同一毫秒多个点，t 会重复 → 斜率除零）。
 *
 * ★ 判定阈值 TH 已由 24 段真机波形实测定标（v16 纯趋势 → v17 动作结构分流
 *   → v18 节奏口径澄清 → v19 节奏滑窗 2s观察/1s确认
 *   → v20 缓呼两关新增「呼相突发塌陷（突然缩肚）」err_A 判定）。
 *   仍是单人样本，verdict 只作教学提示，不作晋级硬判据。
 * ============================================================ */

/* v36：声音指纹采集工具（纯本地模块，与腰带同页；不联网、不碰判定内核） */
const VP = require('./voiceprint-local.js')

const SERVICE_KEY = 'cddf1001'
const PHY_SERVICE  = 'CDDF1001-30F7-4671-8B43-5E40BA535EB9'  // phyphoxBLE 标准服务
const CHAR_KEY    = 'cddf1002'
const isDataService = (u) => (u || '').toLowerCase().indexOf(SERVICE_KEY) >= 0
const isDataChar    = (u) => (u || '').toLowerCase().indexOf(CHAR_KEY) >= 0

const MAX_CANVAS_W = 16000
/* ★ X 轴可缩放视窗：1s（最放大）→ 60s（最缩）。
   画布宽度固定 = 视窗宽度，只画当前时间窗内的点，且【逐点 lineTo，无抽样无桶】。
   px/s = 画布绘图区宽 / spanSec，1s 档约 290px/s，60s 档约 4.8px/s（接近旧固定 4px/s）。 */
const ZOOM_SPANS   = [1, 2, 5, 10, 20, 30, 60]
const DEFAULT_SPAN = 10
/* 读数 setData 节流：v14 每 120ms 来一帧 38 点，只有帧末保留点 allowUi=true，
   所以读数天然 8.3Hz；UI_MS=30 只是上限闸，不再决定实际刷新率。
   想更快只能缩短 BATCH_MS（固件侧），小程序侧改这个数无效。 */
const UI_MS        = 30
const CHART_MS     = 100    // 画布重绘：10Hz；只画窗内点，窗最大 60s ≈ 19200 点
const DRAW_BUDGET_MS = 25   // 单次 drawChart 超过它就跳过下一 tick，给 BLE 回调让路
const R0_WINDOW_MS = 1500   // 冻结 TARE0 / R0 的静止窗口
const SHORTBUF_MS  = 2500   // 短窗（显示/预紧观察）
/* ★ 按【物理时长】定窗口：160 点/秒 × 10 秒 = 1600 帧。
   旧值 3200 是 320Hz 口径；降到 160Hz 后若不改，窗口悄悄变成 20 秒，
   analyze 每 1.5s 遍历帧数没减半，原本「10 秒预警窗口」的语义也丢了。
   改 1600 = 恢复 10 秒窗口 + 每 1.5s 判定计算量真正减半。 */
const PREVIEW_WIN    = 1600
/* v17 染色确认：观察窗 PREVIEW_WIN(10s) 内只确认较早的 5s，且颜色只升不降 */
const CONFIRM_LAG    = 800      // 800 帧 ≈ 5.05s（160 点/秒）
/* 1kg 预紧校验已按需求移除：点「就绪」直接把当前值归零为基线 R0。 */
const STABLE_KG    = 0.12   // 参考值：1.5s 静止窗内允许的最大波动（现以 driftRaw 为主判据）
const BASE_KEY     = 'ksst_belt_baseline_v1'  // 本地采样基准（按 mode 聚合）
const BFIX_KEY     = 'ksst_belt_bfix_v1'      // 本地 b 校正（换 ADC 后单点反推）
const SIGN_KEY     = 'ksst_belt_sign_v1'      // 本地方向校正

/* ★ kg 显示：读数/绝对力/曲线/Y 轴统一走 kg 相对量（相对就绪基线 R0）。
   CSV 仍保留 F_raw 与 F_dR 原始 counts 两列，判定内核本来就走 p.kg，不动。
   要看原始计数把这一行改成 1 即可（两组显示共用同一份数据，只是量纲不同）。 */
const RAW_DISPLAY = 0

/* ★ 录制时长/帧数上限已按需求移除：_frames 一直累积到用户主动停止或导出。
   绘图(二分视窗)、实时预警(PREVIEW_WIN 滑窗)、Y 轴(_peak 增量)全是 O(窗)/O(1)，
   不会随总帧数变慢。仅【结束时判定】用最近 ANALYSIS_WIN 帧做窗口，
   避免录很久后点「结束并出结果」全量 analyze 卡死——这是判定窗口，不是录制上限。 */
const ANALYSIS_WIN = 24000      // 24000 帧 ≈ 150 秒（160Hz）；判定窗口按物理时长定
const LONG_HINT_WIN = 24000     // 超过后每 60 秒温和提示一次「建议导出」，不停止录制

/* ★ 精准采样率上限：以「1 秒 5 次急吸急呼」为基准反推
   5Hz → 周期 200ms、单沿 100ms。急吸急呼近三角波，保形需留到 5 次谐波(25Hz)，
   奈奎斯特下限 50Hz；工程余量 3 倍 → 160Hz，单沿 16 点、点间隔 6.25ms。
   此时 t50/拐点误差 ±3.1ms(单沿 3.1%)、头尾斜率比每侧约 5 点，
   curvTrusted 稳定为 true；再往上只改善 1~2ms，而织带+腹壁机械低通已滤掉 >20~30Hz，
   多采的是噪声。80Hz(单沿 8 点)是刚过门槛的下限，320Hz 是 2 倍过采样。
   固件仍 320SPS 全量发（不改协议、不重刷），手机端 2:1 等距抽取到 160，
   入库/判定/CSV/绘图全链路统一 160 点/秒，数据量与绘图开销减半。 */
const RATE_CAP_HZ   = 160      /* 精准测量与绘图的上限（点/秒） */
const KEEP_DIV      = 2        /* 固件 320 / 2 = 160；设 1 可随时回到全量 320 */
const EFF_HZ        = 320 / KEEP_DIV
const DRAW_RATE_CAP = RATE_CAP_HZ

/* ---- v14 单帧批协议（与固件 Belt.ino 一致）----
   固件：320 SPS 全量采 → 每 120ms 取最新 38 点 → 【1 个 172B 帧】发出
        = 8.333 notify/秒，120ms = 4×30ms = 8×15ms 精确对齐 BLE 连接栅格
   ★ 根治「年龄缓慢变大」：v8 的 100ms 帧周期除不尽 30ms 栅格，
     帧被栅格化成 90/120ms 交替，实测平均 103ms/帧 → 交付 9.7 < 生产 10，
     年龄以 +30ms/s 线性累积。120ms 对齐后生产=交付，零缺口。
   帧内 38 点 × 3.125ms = 118.75ms，帧间 1.25ms 空隙（固件环形缓冲取最新
   38 点，约 0.4 点/帧溢出丢弃，占 1%），帧长恒定 172B。
   大帧必须靠 MTU 协商：固件 PhyphoxBLE::setMTU(182)，Android 由本页
   wx.setBLEMTU({mtu:185}) 请求，iOS 系统自动协商到 185（payload 182）。
   若 MTU 停在 23，172B 帧会被静默截断成 20B → 见 mtuHint 诊断。
   小程序 2:1 抽取后入库 19 点/帧 = 158.3 点/秒；EFF_HZ=160 是标称上限
   （判定内核按实测 hz 自适应，1% 偏差无影响）。 */
const BATCH_MS     = 120
const SAMPLE_DT_MS = 1000 / 320          /* 3.125 ms/点（全量 320Hz） */
const BATCH_N      = 38                  /* 每帧 38 点，覆盖 118.75ms */
const FRAME_HDR    = 5                   /* MAGIC / seq / b / signDir / dt */
const FRAME_FLOATS = FRAME_HDR + BATCH_N /* 43 float = 172B */
const NOTIFY_HZ    = 1000 / BATCH_MS      /* 8.333 notify/秒 */
const MTU_ATT      = 185                 /* 请求 ATT_MTU；payload = MTU - 3 = 182 */
const FW_MAGIC     = -1.0e30             /* 帧首通道标记 */
const B_FALLBACK   = 329575              /* 帧头到达前用实机标定值，避免 kg 失真 */
/* ★ v11：只保留两个「只读提示」阈值，不再有任何丢帧/追最新状态机。
   500ms 以下视为健康；0.5~2s 温和提示；>2s 建议断开重连（BLE 重新协商连接间隔）。
   历史常量 AGE_TREND_FRAMES / AGE_RELEASE_MS / AGE_SETTLE_FRAMES / AGE_MAX_SKIP /
   LAG_GROW_MS 全部随追最新状态机一起删除。 */
const AGE_WARN_MS       = 500   /* 温和提示「相位偏移」，不丢帧 */
const AGE_HARD_LIMIT_MS = 2000  /* 提示断开重连，仍不丢帧 */
const LAG_LIMIT_MS      = 500   /* 慢跟踪健康阈值 / 兼容旧诊断口径 */
/* ★ v12 有界丢帧追赶：年龄 ≥ 一帧周期(100ms) 时只丢【当前这一帧】，
   一次「积压会话」最多丢 3 帧，之后彻底停手继续入库 —— 永远不会冻屏。
   配额只有在连续 20 帧年龄 < 一帧周期（队列真回到健康）后才重置，
   所以持续交付不足时整个录制最多丢 3 帧，不会再出现「快进 244 帧 / 已录 0 帧」。 */
const CATCHUP_MAX_DROP   = 3
const CATCHUP_SETTLE_FRAMES = 20
/* ★ v13：丢帧只有在【逻辑层是瓶颈】时才有收益。
   年龄是「队列深度」，由 固件入队 P 与 BLE 出队 D 之差决定；notify 已经出队，
   是否 ingest 完全不改变队列。唯一能让 D 变大的通道是「回调变轻 → 微信连交存货」，
   所以处理/绘制 p95 高时才允许丢帧，链路本来就闲时丢帧是纯丢数据、零收益。
   稳态交付不足（D<P）只能靠断开重连重新协商连接间隔解决。 */
const LOGIC_BUSY_PROC_MS = 30   /* 处理 p95 超过 30ms 才算逻辑层瓶颈 */
const LOGIC_BUSY_DRAW_MS = 60   /* 绘制 p95 超过 60ms 才算视图层瓶颈 */
const AGE_SLOPE_WIN      = 30   /* 滚动 30 帧（约 3.6 秒）算年龄斜率 */
const AGE_SLOPE_GROW     = 10   /* 年龄每秒净增 >10ms 判「持续增长」 */
/* ★ 显示/判定统一翻向：实测腰腹用力时 (R-R0) 为负，翻过来让施加力为正。
   只作用于 kg 量纲（判定内核、CSV F_kg、读数、峰值都跟着走），
   原始 counts（F_raw / F_dR）不动，仍是传感器真实码值。 */
const SIGN_DISPLAY = -1
/* ---- 延迟分段探针（只测不改协议）----
   回调入口 → 解析/ingest 完 → setData 调用 → setData 回调（视图层）
   再加「相邻帧到达间隔」与「实际帧长」，覆盖 BLE 交付 / 微信回调排队 /
   逻辑层处理 / 视图层渲染四个环节。样本环形存 100 帧，1Hz 汇总一次 setData，
   诊断本身不成为新的延迟源。 */
const DIAG_N       = 100
/* ★ v85 绘图池：视窗最大 60s × 160 点/秒 + 1，一次分配全程复用。
   v84 每次 drawChart 最多新建 1601 个 {x,y,m} + buckets 对象 + keys 数组
   + runs 数组（10Hz → 1.6 万短命对象/秒），是 JSCore GC 抖动的主因。 */
const PLOT_CAP     = 60 * 160 + 2
function pctl(arr, p) {
  if (!arr.length) return 0
  const a = arr.slice().sort((x, y) => x - y)
  return a[Math.min(a.length - 1, Math.floor(a.length * p))]
}

/* 旧 v6 小包兼容（5 点/包 20B），仅在刷了旧固件或 MTU 协商失败时出现 */
const PACK_N       = 5
const PACK_DT_MS   = 1000 / 160 * PACK_N

/* 按时间轴 t 二分定位（_frames 单调；丢批留空洞仍单调）。
   视窗绘图只取窗内区间，O(log n) 定位 + O(窗内点数) 逐点落笔。 */
function lowerBoundByT(arr, t) {
  let lo = 0, hi = arr.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (arr[m].t < t) lo = m + 1
    else hi = m
  }
  return lo
}

/* ===== ANALYSIS CORE =====（纯函数，可独立测试） */
function med(arr) {
  if (!arr || !arr.length) return 0
  const a = arr.slice().sort((x, y) => x - y)
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}
function inRange(v, r) { return v >= r[0] && v <= r[1] }
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v) }

/* 历史沿革（现版 TH 已是实测定标的纯趋势量，不再含绝对 kg / ms / 斜率）
 *
 * v3.3 按老师给的四关规定修订：
 *  · 缓吸缓呼「越慢越好、吐尽可能久」→ 不设时长上限，只看趋势（trendOnly）
 *  · 急吸急呼最高 1 秒 5 次 → 周期 200ms、单沿约 100ms，
 *    fast 相下限从 220/200ms 降到 60ms，否则 5Hz 样本会被全判 retry
 *  · 急吸缓呼「何时开始呼由学生决定」→ 吸后停顿不判憋气（allowHold）
 */
/* ★ TH v16：纯趋势判定（2026-12，由「罗老师采样合集.xlsx」24 段真机波形实测定标）
   用户口径：不锁死力的大小 —— 每个人的力量、爆发力、反应速度都不一样，只看趋势。
   因此删除全部「绝对 kg / 绝对 ms / 绝对斜率」门槛，改用无量纲相对量：
     · 吸/呼相对速率比 sr = slopeIn/slopeEx、时长比 tr = Tin/Tex（同一个人这一口气里谁快）
     · 上升沿占比 riseT/Tin、单调比 mono、半程时刻 t50、头尾斜率比 curvRatio（形状趋势）
     · 节奏相对目标档位（只拦明显偏慢）、整段中位数 / p75 / 不合格周期占比
   ref 与迟滞仍相对整段自身，天然自适应个体幅值，不锁力大小。
   v18：节奏口径澄清——整段平均(cycles/时长)与典型间隔分开显示，证明高档存在
       真实中途减速/停顿，不是漏检峰谷（迟滞放宽24倍周期数几乎不变）。
   v19：节奏改滑窗 2s观察/1s确认，窗内吸起点间隔中位频率为判据，≥70% 窗达标才过。
       只设下限（名义线-0.5=档-1.0），上限不设：双侧±0.5会把2次档过率打到11~30%。
       形状判据仍整段。标准组 17/19 → 18/19，急急5次2 由 retry 变 pass。
   v20：缓呼两关（缓缓/急缓）呼相内检出「突发塌陷 = 突然缩肚」→ err_A + 染红。
       用吸相幅值归一避免塌陷稀释 ref；标准缓呼 6 段 0 误检、真缩肚 3/3 检出、
       合成注入 90.7% 覆盖。缓吸急呼（有意急呼）与急吸急呼不启用。
  定标样本：缓缓/急缓/缓急各 3 段，急急 2/3/4/5 次共 10 段（去重后 19 段标准），
        缩肚 3 段 + 没有鼓肚唱歌 2 段作负样本；帧率 158.3Hz、单沿 p25 15~27 点。
   全量回测：标准组 17/19 pass；唯一 err_B 是「急急2次3」31% 周期真有前快后慢。 */
const TH = {
  /* 自身相对幅值门槛（唯一保留的幅值类判据，分母是整段自身 ref，不是 kg） */
  minAmpRatio:    0.10,

  /* 采样充分性：与个体力量无关，只判「点数够不够采信曲率」。
     用 p25 点数而非 min，避免个别毛刺碎段把整段正常波形误判混叠。 */
  minPtsPerSeg:    6,
  absMinPtsPerSeg: 4,
  hfAbsMinHz:      20,

  /* 趋势连续性：单调比（无量纲）。实测缓缓/急缓 monoIn p25 0.56~0.97。 */
  trendMonoMinI:  0.50,       // 单周期实测缓缓/急缓 monoI 0.52~0.93
  trendMonoMinE:  0.50,       // 缓缓3 呼相 0.53，0.55 会误卡
  trendMonoMinEFast: 0.35,   // 缓急的急呼相实测 0.41~0.54，单独放宽

  /* 急吸缓呼：吸相对更快，或「快吸 + 自由停顿」（上升沿占比小） */
  srFastSlowMin:  1.00,
  riseHoldMax:    0.70,

  /* 缓吸急呼：呼明显快于吸 —— 实测速率比 0.16~0.42，其余各组 ≥0.63，干净分开 */
  srSlowFastMax:  0.80,       // 单周期实测缓急 0.37~0.71，其余慢档 ≥3.53
  trSlowFastMin:  1.20,       // 缓急实测 1.29~2.20

  /* 急吸急呼：吸呼均衡区间（实测 0.97~2.02） */
  srBalancedMin:  0.45,
  srBalancedMax:  2.80,

  /* 节奏：教学口径的缓急分型（次/秒），不是力量/爆发力。
     高频档只拦「明显低于目标」，绝不要求 ±25%（实测老师本人 5 次档也只做到 3.4~4.0）。 */
  cycSlowMax:     0.35,
  cycFastSlowMax: 0.60,
  cycSlowFastMax: 0.80,
  /* v17 宽松节奏（老师口径）：目标 4 次 → 3.5、目标 5 次 → 4.5 就 OK，
     即「目标 - 0.5」。2/3 次按同一规则：1.5 / 2.5。
     cycHz 是迟滞切段数/秒，与真实呼吸次数有约 ±0.5 的计数偏差，
     所以判定线再加 freqCountTol：仍拦「明显拖慢」，绝不要求 ±25% 对齐。
     把 freqCountTol 改 0 即严格按名义线 3.5 / 4.5。 */
  freqSlack:      0.50,
  freqCountTol:   0.50,
  freqHardRatio:  0.55,          // 兼容旧诊断口径，v17 不再用于否决
  freqTolAbs:     1.20,          // 仅用于 detail 展示，不否决
  freqTolRatio:   0.35,
  /* ★ v19 节奏滑窗（老师提案 + 24 段实测）：2 秒观察 / 1 秒确认，
     窗内「吸段起点间隔中位数的倒数」= 窗频；下限 = 名义线 - freqCountTol，
     上限不设（2 次档实测窗频 3.4~3.7，双侧 ±0.5 会把 2 次档误杀到 11~30% 过率）。
     ≥freqWinPassFrac 的窗达标才算节奏过；天然避开首尾无效段与一次中途停顿污染整段。
     形状判据（一口气放掉 / 支撑 / 单调比）仍按整段，不滑窗。 */
  freqWinObsMs:   2000,
  freqWinStepMs:  1000,
  freqWinMinDt:   3,             // 窗内至少 3 个间隔才计入有效窗
  freqWinPassFrac: 0.70,

  /* 急吸缓呼起始 U 型凹：胸式急吸那一瞬腹部先往里收、力位掉到零线以下，再猛鼓起。
     ★ v33 老师更正：这是【急吸成立的正向标志，且是必需条件】，不是错误。
       旧版逐段染色里 detectNeg 把它当「耸肩/胸式吸」判 err_A/染红，
       v30 的 turns、v32 的 dip bounce 又把它当「掉下来又上去」标黄 —— 口径全反了。
     凹深/回升全相对自身 ref（不锁 kg），凹宽 ≤900ms 是突发动作的形态尺度。
     单周期口径实测：急缓 3 段 0.15/0.16/0.19ref，缓缓/缓急/负样本 0.00~0.03。 */
  notchMinN:      0.06,
  notchMaxMs:     900,
  notchRiseMinN:  0.60,
  notchExemptPadMs: 100,

  /* 歌唱状态「平稳平台 → 突发塌陷」单次错误事件（只在 sing 启用） */
  collapseDropN:   0.80,
  collapsePreMaxN: 0.60,
  collapseMadN:    0.15,
  collapseMaxMs:   400,
  /* ★ v20「缓呼时突然缩肚」：只在缓吸缓呼 / 急吸缓呼两关的呼相内启用。
     归一用【吸相幅值】而非整段 ref —— 塌陷本身会把整段 ref 拉大，自我稀释导致漏检。
     全部相对自身，不锁 kg / ms 绝对值（400ms 是突发动作的形态尺度）。
     缓吸急呼的有意急呼与塌陷同构，靠模式上下文隔离，不启用。 */
  exCollapseDropN:    0.45,   // 350ms 内降幅 ≥0.45×吸相幅值（标准缓呼实测最高 0.41）
  exCollapsePreMaxN:  0.35,   // 降前 1.2s 净变化（缓呼缓慢下降也满足）
  exCollapseMadN:     0.15,   // 降前 1.2s 波动（平台/缓降）
  exCollapseMaxMs:    400,    // 突发塌陷时长上限

  /* 形状趋势（实测定标，保留）：标准高频 curvEx p75 0.9~4.93、t50Ex p10 0.24~0.46 */
  curvPassMax:    3.80,
  curvLooseMin:   8.00,
  t50PassMin:     0.22,
  badDropFracMax: 0.25,          // 「一口气放掉」周期占比 >25% 才判 err_B
  curvErrBP75:    6.40,          // 呼段头尾斜率比 p75 >6.4：整段回缩都偏被动/前快后慢

  /* 整段一致性：中位数代表整段趋势，逐周期硬判只用于染色，不再否决整段 */
  minPassFrac:    0.50,

  /* ★ v29 单周期「乱动」判据：一次呼吸只允许一组吸/呼，反复鼓收不是一次呼吸。
     用 findTurns(det, 相对自身 ref 的迟滞) 数方向反转，纯趋势量、不锁 kg / ms。
     24 段真机样本：9 段单周期标准动作 turns 1~12 / peaks 1~6；
     7 类合成乱动 turns 32~1112 / peaks 16~556，阈值留 1.5 倍以上余量。
     实测 9/9 标准零误伤、21/21 乱动全命中。 */
  oneShotTurnsMax: 18,
  oneShotPeaksMax: 8,

  /* ★ v30 单周期「2 秒观察 / 1 秒确认」滑窗分级（老师提案 + 24 段真机实测）。
     旧版关末用整段(最长 150s)全局主峰切两段 + 趋势中位数，局部偏差被整段稀释，
     所以「很不标准也只是标黄、想标黄都很难」。改为每 1 秒步进、用最近 2 秒数据
     判定其中较早的 1 秒；窗口短，局部趋势破坏不会被长段平均掉。
     ★ 判据只用【迟滞方向反转数 turns】，不设任何「期望方向」：
       hyst 相对整段自身 ref，属无量纲趋势量，不锁 kg / ms / 绝对斜率。
       试过「主峰前该升、主峰后该降」的期望方向回撤(backN)，以及回撤/窗内幅值：
       前者对「第二周期上升段」会误判（模拟 0.15Hz 正弦 8s 被染 25% 红），
       后者把缓呼段的噪声级回撤放大成「整段逆行」（标准段误染 28% 红）。
       只用 turns 反而最干净，也不再假设「整段只有一次吸呼」，更贴合只看趋势的口径。
     实测：标准段 9 段 220 窗 turns p95=1 / max=2；7 类乱动确认窗 3~13。
       定标结果：标准段误伤 0.6%（橙）、红窗 0 个；7 类不标准覆盖 71.8%（红 64.1%）；
       模拟理想正弦零误伤。 */
  slideObsMs:         2000,
  slideStepMs:        1000,
  slideWarnTurns:     2,
  slideBadTurns:      3,

  /* ★ v32「掉下来又上去」局部松/抖（老师口径：缓呼过程掉一下又回去明显是松了或抖了）。
     v30/v31 的滑窗只用 120ms 平滑通道上的 turns，局部 V 型下冲被平滑削掉大半：
     实测在缓呼沿注入 300ms / 0.35~0.6ref 下冲，命中窗 turns 仍 0~1、全绿。
     补一条短平滑(30ms)通道上的【局部回升量 bounce】：
       对每个点取前/后 slideDipWinMs 内的局部最高(谷→回升)或最低(峰→回落)，
       bounce = min(前高,后高)-谷  或  峰-max(前低,后低)，取全窗最大 / 整段自身 ref。
     正常缓呼沿在 400ms 内单调下降、没有回升 → bounce≈0；
     「掉下来又上去 / 抖一下」必然产生回升或回落 → 抓到。
     全相对自身 ref，不锁 kg / 绝对斜率；400ms 是突发动作的物理形态尺度，
     与 v20 塌陷检测一致。
     实测：9 段标准动作 229 个确认窗 bounce 中位 0.039 / p95 0.167 / p99 0.491；
       注入 250~300ms、0.35~0.6ref 下冲/上凸的事件窗 bounce 0.215~0.636。
     定标：≥slideDipWarnN 标橙、≥slideDipBadN 标红。 */
  slideDipWinMs:      400,
  slideDipWarnN:      0.20,
  slideDipBadN:       0.45,
  slideVerdictBadFrac: 0.20,   // 红窗比例 >20% → 整段判 err_B

  /* ★ v31「动作已经没做了，判定还在继续」标红（老师口径）。
     缓吸缓呼常是「先放松了、再过几秒才点结束」，这段力已掉完且不动，
     旧版被当成正常趋势算进整段判定，所以判定怪怪的、也一直显示绿。
     全相对自身 ref 的无量纲量，不锁 kg / ms / 绝对斜率：
       act   1 秒块内平滑通道峰谷差 / ref（放松段≈0.00，正常缓呼末段 0.08~0.16）
       flat  「力掉完了」：块内均值接近起始放松基线(|f|<idleBaseN×ref)，
              或接近本遍最低位((f-lo)/span<idleLoPosN)；两者取或。
              实测吸后高位停顿 f≈0.8~1.1ref 且 pos≈0.8~0.95，两条都不满足 → 不误判。
       hadAct 该块【之前】是否出现过显著活动块(act≥idleHadActN)，
              用来挡住「吸相起点还没开始动」和「重置后重新开始」的静息段；
              用前缀活动而非全局主峰，「重新做动作」时前面的放松段仍能被标红。
     命中即染红，但【不计入动作判定 / 不升级 verdict】：做完动作后放松几秒
     不是动作做错，只是「这里没在做动作」，动作段的判定不该被尾段污染。 */
  idleBlockMs:      1000,
  idleActN:         0.05,
  idleBaseN:        0.30,
  idleLoPosN:       0.10,
  idleHadActN:      0.20,

  /* 负坑（胸式吸）：深度相对自身 ref；70~800ms 是胸式下冲的物理形态尺度，
     与个体力量/爆发力无关；回看窗口按 0.35×周期相对约束。 */
  negDepthRatio:  0.15,
  negMinMs:       70,
  negMaxMs:       800,
  reboundMaxMs:   1000,
  platformRatioMin: 0.35,      // 胸腹切换平台：呼段占本周期比例，不用绝对 ms

  /* 以下两项仅为兼容旧调用签名保留，v16 不再参与判定 */
  passCycles:     2,
  passCyclesSlow: 1
}

const MODES = {
  sing:         { label: '歌唱状态', judge: false },
  /* 缓吸缓呼：越慢越好、吐尽可能久 → 不设时长上限，只判趋势 */
  slow_slow:    { label: '缓吸缓呼', inhale: 'slow', exhale: 'slow',  support: false, chest: false,
                  judge: true, trendOnly: true },
  /* 急吸缓呼：猛吸越快越好；吸完何时开始呼由学生决定，停顿不算错 */
  fast_slow:    { label: '急吸缓呼', inhale: 'fast', exhale: 'slow',  support: false, chest: false,
                  judge: true, allowHold: true, fastInNoLower: true },
  slow_fast:    { label: '缓吸急呼', inhale: 'slow', exhale: 'fast',  support: false, chest: false,
                  judge: true, fastExNoLower: true },
  /* 急吸急呼：1 秒 2~5 次，短平滑窗 + 动态帧率要求 */
  fast_fast:    { label: '急吸急呼', inhale: 'fast', exhale: 'fast',  support: true,  chest: false,
                  judge: true, highFreq: true, fastInNoLower: true, fastExNoLower: true },
  // 判定内核保留「胸腹切换」，但按 v3 流程 UI 只暴露 5 种；需要时加回 UI_MODES 即可
  chest_switch: { label: '胸腹切换', inhale: 'fast', exhale: 'slow',  support: true,  chest: true,  judge: true }
}

/* 急吸急呼的目标档位：点该模式后弹窗选，随每一帧写进 CSV 的 target_hz 列 */
const FREQ_OPTIONS = [2, 3, 4, 5]

/* 界面上的 5 种模式（顺序即用户说的顺序） */
const UI_MODES = [
  { key: 'sing',      label: '歌唱状态', desc: '只画曲线，不判定对错', judge: false },
  { key: 'slow_slow', label: '缓吸缓呼', desc: '越慢越好 · 只判趋势，不限时长', judge: true },
  { key: 'fast_slow', label: '急吸缓呼', desc: '猛吸越快越好 · 何时起呼由学生定', judge: true },
  { key: 'slow_fast', label: '缓吸急呼', desc: '慢吸 + 短促快呼', judge: true },
  { key: 'fast_fast', label: '急吸急呼', desc: '1 秒 2~5 次 · 自动数出每次变化', judge: true }
]
/* 本次要不要判定：采样模式 或 歌唱状态 都不判 */
function shouldJudge(sampleMode, modeKey) {
  if (sampleMode) return false
  const m = MODES[modeKey]
  return !!(m && m.judge)
}

/* 3 点中值：只去单点毛刺，保留 100~300ms 的负坑形状 */
function med3(pts) {
  return pts.map((p, i) => ({
    t: p.t, R: p.R,
    f: (i === 0 || i === pts.length - 1) ? p.f : med([pts[i - 1].f, p.f, pts[i + 1].f])
  }))
}

/* 平滑通道：3 点中值 + n 点滑动平均（n 由采样率算出，约 120ms） */
function smooth(pts, n) {
  const m = med3(pts)
  const w = Math.max(3, n | 0)
  const out = []
  let s = 0
  for (let i = 0; i < m.length; i++) {
    s += m[i].f
    if (i >= w) s -= m[i - w].f
    out.push({ t: m[i].t, f: s / Math.min(i + 1, w) })
  }
  return out
}

/* 线性去趋势：去掉温漂 / 歌唱支撑把基线整体抬升的慢变分量 */
function detrend(pts) {
  if (pts.length < 3) return pts.slice()
  const t0 = pts[0].t
  let st = 0, sf = 0, stt = 0, stf = 0
  pts.forEach(p => {
    const x = (p.t - t0) / 1000
    st += x; sf += p.f; stt += x * x; stf += x * p.f
  })
  const n = pts.length, den = n * stt - st * st
  const a = Math.abs(den) < 1e-9 ? 0 : (n * stf - st * sf) / den
  const c = (sf - a * st) / n
  return pts.map(p => ({ t: p.t, f: p.f - (a * (p.t - t0) / 1000 + c) }))
}

/* 迟滞转折点：避免小抖动把一段呼吸切碎 */
function findTurns(pts, hyst) {
  const turns = []
  if (pts.length < 3) return turns
  let minV = pts[0].f, maxV = pts[0].f, minI = 0, maxI = 0
  let dir = 0, extI = 0, extV = pts[0].f
  for (let i = 1; i < pts.length; i++) {
    const v = pts[i].f
    if (dir === 0) {
      // 方向未定时必须同时记 min/max：若每步把 extV 跟成当前值，
      // 单帧变化永远小于 hyst，会卡在 dir=0 出不来（一个真实的切段 bug）
      if (v > maxV) { maxV = v; maxI = i }
      if (v < minV) { minV = v; minI = i }
      if (maxV - minV >= hyst) {
        dir = maxI > minI ? 1 : -1
        extI = i; extV = v
      }
      continue
    }
    if (dir === 1) {
      if (v > extV) { extI = i; extV = v }
      else if (extV - v >= hyst) {
        turns.push({ i: extI, t: pts[extI].t, f: extV, kind: 'peak' })
        dir = -1; extI = i; extV = v
      }
    } else {
      if (v < extV) { extI = i; extV = v }
      else if (v - extV >= hyst) {
        turns.push({ i: extI, t: pts[extI].t, f: extV, kind: 'valley' })
        dir = 1; extI = i; extV = v
      }
    }
  }
  return turns
}

function buildSegments(turns) {
  const segs = []
  for (let i = 0; i < turns.length - 1; i++) {
    const A = turns[i], B = turns[i + 1]
    if (B.i <= A.i) continue
    let kind = null
    if (A.kind === 'valley' && B.kind === 'peak') kind = 'inhale'
    else if (A.kind === 'peak' && B.kind === 'valley') kind = 'exhale'
    if (!kind) continue
    segs.push({ kind, i0: A.i, i1: B.i, t0: A.t, t1: B.t })
  }
  return segs
}

/* 段特征：时长、归一化斜率、t50、头/尾斜率比（曲率代理量） */
function segFeatures(a, b, pts, ampRef) {
  const sub = pts.slice(a, b + 1)
  if (sub.length < 3) return null
  const f0 = sub[0].f, f1 = sub[sub.length - 1].f
  const T = sub[sub.length - 1].t - sub[0].t
  if (T <= 0) return null
  const amp = Math.abs(f1 - f0)
  const dir = Math.sign(f1 - f0)
  const ref = Math.max(ampRef, 1e-6)

  let t50 = NaN
  const half = f0 + (f1 - f0) / 2
  for (let i = 1; i < sub.length; i++) {
    if (dir > 0 ? sub[i].f >= half : sub[i].f <= half) { t50 = (sub[i].t - sub[0].t) / T; break }
  }
  if (!isFinite(t50)) t50 = 0.5

  const slopeOf = (s, e) => {
    const lo = Math.max(0, s), hi = Math.max(lo + 2, e)
    const arr = sub.slice(lo, Math.min(hi, sub.length))
    if (arr.length < 2) return 0
    const tt = arr[0].t
    let sx = 0, sy = 0, sxx = 0, sxy = 0
    arr.forEach(p => { const x = (p.t - tt) / 1000; sx += x; sy += p.f; sxx += x * x; sxy += x * p.f })
    const n = arr.length, d = n * sxx - sx * sx
    return Math.abs(d) < 1e-9 ? 0 : (n * sxy - sx * sy) / d
  }
  const headEnd = sub.findIndex(p => p.t - sub[0].t >= T * 0.2)
  const tailBeg = sub.findIndex(p => p.t - sub[0].t >= T * 0.8)
  const head = Math.abs(slopeOf(0, headEnd < 0 ? 2 : headEnd))
  const tail = Math.abs(slopeOf(tailBeg < 0 ? sub.length - 3 : tailBeg, sub.length))
  const curvRatio = tail > 1e-6 ? head / tail : (head > 1e-6 ? 99 : 1)

  /* 单调比例：缓吸缓呼「只监测趋势」的核心量。
     不看绝对秒数，只看这一沿是不是持续朝一个方向走、不来回抖。 */
  let monoSteps = 0
  for (let i = 1; i < sub.length; i++) {
    if (dir > 0 ? sub[i].f >= sub[i - 1].f : sub[i].f <= sub[i - 1].f) monoSteps++
  }
  const mono = sub.length > 1 ? monoSteps / (sub.length - 1) : 1

  /* 上升/下降沿「实际走完」的时刻。急吸缓呼允许吸完后自由停顿，
     迟滞会把平台并进吸段；只看 riseT 才不会把 150ms 的猛吸误判成 3 秒慢吸。 */
  const target90 = f0 + (f1 - f0) * 0.9
  let riseT = T
  for (let i = 1; i < sub.length; i++) {
    if (dir > 0 ? sub[i].f >= target90 : sub[i].f <= target90) {
      riseT = Math.max(1, sub[i].t - sub[0].t); break
    }
  }

  return {
    T, amp, dir, t50, head, tail, curvRatio, mono, riseT,
    slopeN: (amp / ref) / (T / 1000),
    slopeRiseN: (amp / ref) / (riseT / 1000),
    t0: sub[0].t, t1: sub[sub.length - 1].t, i0: a, i1: b
  }
}

/* 原始通道检负坑（胸式吸那一瞬间腹围变小的力学反相）
   ★ 320Hz 打包版实测抓到：若窗口跨过「吸段起点」向后取，正常呼吸的呼谷
     （单调下降到起点才触底）会被当成负坑 → 1 秒 5 次整关误判 err_A。
     对齐固件内核已验证的判据：窗口严格在吸段起点之前，且触底后必须明显回升。 */
function detectNeg(raw, t0, t1, ampRef, th) {
  const w = raw.filter(p => p.t >= t0 && p.t <= t1)
  if (w.length < 3) return null
  let minF = Infinity, minT = 0, minI = -1
  w.forEach((p, i) => { if (p.f < minF) { minF = p.f; minT = p.t; minI = i } })
  const depth = -minF
  if (depth < th.negDepthRatio * ampRef) return null
  // 正常呼谷是单调下降、最低点就在窗口末尾；胸式负坑是「下冲后顶回来」
  if (minI >= w.length - 2) return null
  if (w[w.length - 1].f - minF < th.negDepthRatio * ampRef) return null
  const lim = -th.negDepthRatio * ampRef * 0.5
  let first = -1, last = -1
  w.forEach(p => { if (p.f < lim) { if (first < 0) first = p.t; last = p.t } })
  const width = first >= 0 ? last - first : 0
  if (width < th.negMinMs || width > th.negMaxMs) return null
  return { depth, width, t: minT }
}

/* v17：除急吸急呼外，全部是「一次吸+一次呼 / 一次错误动作」的单次周期；
   急吸急呼才是十几秒内不停重复的多周期动作。切分方式必须按模式分流。 */
const ONE_SHOT = { slow_slow: 1, fast_slow: 1, slow_fast: 1, sing: 1 }
/* v28：补回 pass 等级。原来 pass 不在表里 → rankMark('pass')===0，
   与「未判定」'' 同级；finishTrial 的只升不降写回条件
   rankMark(c) > rankMark(f.mark) 就恒为 false，判定结果一个字节都写不进帧。
   单周期档（缓缓/急缓/缓急）标准段全是 pass，曲线永远停在未判定墨绿灰；
   急吸急呼档靠 warn/bad 能染上色，才显得只有它判定正常。 */
const MARK_RANK = { '': 0, pass: 0.5, warn: 1, bad: 2 }
function rankMark(c) { return MARK_RANK[c] || 0 }
/* 只升不降：已标黄/红的帧不许被后续窗口抹绿 */
function lockMark(oldC, newC) { return rankMark(newC) > rankMark(oldC) ? newC : oldC }

/* 歌唱状态专属：找全段唯一一次「平稳唱歌 → 突发塌陷（缩肚/没稳住鼓肚）」。
   老师做完错误动作就结束，所以降后是右删失：不要求「回不回平台」，
   只取全段最大的一次事件，纯相对自身 ref，不看 kg 绝对值。 */
function detectCollapse(raw, hz, th) {
  const v = raw.map(p => p.f), T = raw.map(p => p.t), n = v.length
  if (n < 20) return null
  const lo = Math.min.apply(null, v), hi = Math.max.apply(null, v)
  const ref = Math.max((hi - lo) / 2, 1e-3)
  const W = Math.max(6, Math.round(hz * 0.35))
  let bi = W, dmax = -Infinity
  for (let i = W; i < n; i++) {
    const d = v[i - W] - v[i]
    if (d > dmax) { dmax = d; bi = i }
  }
  const i0 = bi - W
  const PW = Math.round(hz * 1.2), pa = Math.max(0, i0 - PW)
  const w = v.slice(pa, i0 + 1)
  const m = (function (a) {
    if (!a.length) return 0
    const b = a.slice().sort((x, y) => x - y)
    return b[Math.floor(b.length / 2)]
  })(w)
  const madN = (function (a) {
    if (!a.length) return 0
    const b = a.map(x => Math.abs(x - m)).sort((x, y) => x - y)
    return b[Math.floor(b.length / 2)]
  })(w) / ref
  const preDeltaN = (w[w.length - 1] - w[0]) / ref
  const dropN = dmax / ref, dropMs = T[bi] - T[i0]
  if (dropN < th.collapseDropN || Math.abs(preDeltaN) > th.collapsePreMaxN ||
      madN > th.collapseMadN || dropMs > th.collapseMaxMs) return null
  return {
    i0: i0, i1: Math.min(n - 1, bi + Math.round(hz * 0.5)),
    dropN: dropN, dropMs: dropMs, t0: T[i0], t1: T[bi]
  }
}

/* ★ v20：缓呼关「呼相内突发塌陷（突然缩肚）」检测。
   与歌唱状态 detectCollapse 的区别：
     · 只在呼相切片内找（缓吸缓呼 / 急吸缓呼两关由调用方控制）
     · 归一用吸相幅值 inh.amp，不受呼相塌陷拉高整段 ref 的自我稀释
     · 降前允许「缓降」（不要求平台），但仍要求 1.2s 内净变化与波动都小
   纯相对量，全部不锁 kg / ms 绝对值（350/400ms 是突发动作的形态尺度）。 */
function detectExhaleCollapse(det, inh, exh, hz, th) {
  if (!inh || !exh || exh.i1 - exh.i0 < 20) return null
  const v = det.map(p => p.f), T = det.map(p => p.t)
  const R = Math.max(inh.amp, 1e-3)
  const W = Math.max(6, Math.round(hz * 0.35))
  let bi = exh.i0 + W, dmax = -Infinity
  for (let i = exh.i0 + W; i <= exh.i1; i++) {
    const d = v[i - W] - v[i]
    if (d > dmax) { dmax = d; bi = i }
  }
  const i0 = bi - W
  const PW = Math.round(hz * 1.2), pa = Math.max(exh.i0, i0 - PW)
  const w = v.slice(pa, i0 + 1)
  const m = (function (a) {
    if (!a.length) return 0
    const b = a.slice().sort((x, y) => x - y)
    return b[Math.floor(b.length / 2)]
  })(w)
  const mad = (function (a) {
    if (!a.length) return 0
    const b = a.map(x => Math.abs(x - m)).sort((x, y) => x - y)
    return b[Math.floor(b.length / 2)]
  })(w)
  const dropN = dmax / R, preN = Math.abs((w[w.length - 1] || 0) - (w[0] || 0)) / R
  const madN = mad / R, dropMs = T[bi] - T[i0]
  if (dropN < th.exCollapseDropN || preN > th.exCollapsePreMaxN ||
      madN > th.exCollapseMadN || dropMs > th.exCollapseMaxMs) return null
  return {
    i0: i0, i1: Math.min(exh.i1, bi + Math.round(hz * 0.5)),
    dropN: dropN, preN: preN, madN: madN, dropMs: dropMs,
    t0: T[i0], t1: T[bi], refInh: R
  }
}

/* ★ v31「动作已结束 / 放松」独立检测通道（纯函数，关末与录制期共用）。
   逐 1 秒块判「力已掉完 + 不再动 + 之前确实做过动作」，命中块整块标红。
   actRefHint：录制期传入本遍已观测到的最大 1s 活动(kg)，防止动作段滑出
   最近 10s 窗后 ref 被放松段的噪声拉小、比值失真；关末传 0 用整段自身。
   hadActHint：录制期传入「本遍是否做过动作」，动作滑出 10s 窗后仍能继续标红放松段；
   返回的 sawAct 供调用方累积，startTrial 重置即「重置后重新开始」。
   absOffset：录制期传观察窗起点在本遍 _frames 中的绝对帧号，让 1s 块按绝对帧号对齐，
   窗口滑动时块边界不漂移；关末传 0。
   b0Hint：录制期传本遍起始放松基线(kg)，避免观察窗滑动后「窗内前 3% 中位」漂到
   动作段、把放松段的力位偏移放大；关末传 null 用段内起始基线（同一口径）。
   调用方一律 rankMark 只升不降写回；重新做动作时活动恢复，后续块自然不再命中，
   已标红的过去放松段保留（那就是「红持续到重新做动作」）。 */
function idleWindowMarks(fr, th, hz, actRefHint, hadActHint, absOffset, b0Hint) {
  const n = fr ? fr.length : 0
  const marks = new Array(n).fill('')
  const whys = new Array(n).fill('')
  const out = { marks, whys, idleN: 0, idleSec: 0, idleFrames: 0, maxActKg: 0, sawAct: false }
  const HZ = hz > 0 ? hz : EFF_HZ
  const STEP = Math.max(20, Math.round(th.idleBlockMs / 1000 * HZ))
  const SW = Math.max(3, Math.round(0.12 * HZ))
  if (n < STEP * 2 + 20) return out
  const kg = fr.map(p => p.kg)
  const head = kg.slice(0, Math.max(10, Math.round(kg.length * 0.03))).sort((a, b) => a - b)
  const b0 = isFinite(b0Hint) ? b0Hint : (head[Math.floor(head.length / 2)] || 0)
  const sm = smooth(med3(fr.map(p => ({ t: p.t - fr[0].t, f: p.kg - b0, R: p.R }))), SW)
  let lo = Infinity, hi = -Infinity
  sm.forEach(p => { if (p.f < lo) lo = p.f; if (p.f > hi) hi = p.f })
  const span = Math.max(hi - lo, 1e-3)
  /* ref 同时接受外部活动参考：录制期动作段已滑出窗时也保持同一把尺子 */
  const ref = Math.max(span / 2, actRefHint || 0, 1e-3)
  const blocks = []
  const start = absOffset ? (STEP - (absOffset % STEP)) % STEP : 0
  for (let a = start; a + 20 <= n; a += STEP) {
    const sub = sm.slice(a, Math.min(n, a + STEP))
    if (sub.length < 20) break
    let slo = Infinity, shi = -Infinity
    sub.forEach(p => { if (p.f < slo) slo = p.f; if (p.f > shi) shi = p.f })
    const actKg = shi - slo
    if (actKg > out.maxActKg) out.maxActKg = actKg
    const mean = sub.reduce((x, p) => x + p.f, 0) / sub.length
    const flat = Math.abs(mean) < th.idleBaseN * ref || (mean - lo) / span < th.idleLoPosN
    blocks.push({ a, b: Math.min(n - 1, a + STEP - 1), act: actKg / ref, flat })
  }
  let hadAct = !!hadActHint
  const why = '动作已结束：力已释放并保持静止（未在做动作）'
  blocks.forEach(bl => {
    if (hadAct && bl.act < th.idleActN && bl.flat) {
      out.idleN++
      for (let i = bl.a; i <= bl.b; i++) {
        if (rankMark('bad') > rankMark(marks[i])) { marks[i] = 'bad'; whys[i] = why; out.idleFrames++ }
      }
    }
    if (bl.act >= th.idleHadActN) { hadAct = true; out.sawAct = true }   // 只认「之前」做过动作，不认本块
  })
  out.idleSec = out.idleN * th.idleBlockMs / 1000
  return out
}

/* ★ v33 起始内收豁免区：仅急吸缓呼、且观察窗含段起点时启用。
   返回「从帧 0 起、属于起始 U 型凹形态」的帧数；这些帧是急吸的正向证据，
   v30 的 turns 与 v32 的 dip bounce 都不该在它们上面算「掉下去又上去」。
   形态度量全相对自身 ref；只覆盖凹的下冲 + 回升到起点水平 + 一小段余量，
   不覆盖整段吸相（实测凹宽 454/568/726ms，峰值在整段 11~21%），
   所以后面缓呼里的塌陷 / 局部松抖照样判错。 */
function notchExemptCount(ys, ref, hz, th) {
  const lim = Math.min(ys.length, Math.max(20, Math.round(th.notchMaxMs / 1000 * hz)))
  if (lim < 20) return 0
  let iN = 0, nMin = Infinity
  for (let i = 0; i < lim; i++) if (ys[i] < nMin) { nMin = ys[i]; iN = i }
  if ((ys[0] - nMin) / Math.max(ref, 1e-6) < th.notchMinN) return 0
  let iR = lim
  const rLim = Math.min(ys.length, lim * 2)
  for (let i = iN + 1; i < rLim; i++) if (ys[i] >= ys[0]) { iR = i; break }
  return Math.min(ys.length, iR + Math.round(th.notchExemptPadMs / 1000 * hz))
}

/* ★ v32 局部回升量：短平滑通道上「掉下来又上去 / 抖一下」的突发偏差（相对 ref）。
   ys 是已减基线的短平滑序列；half 是单侧配对窗口帧数。
   对每个内部点，前/后 half 帧内的局部最高与最低构成两个成对幅值：
     v = min(前最高, 后最高) - 当前   （谷：前面掉下来、后面又上去）
     u = 当前 - max(前最低, 后最低)   （峰：前面冲上去、后面又回落）
   取全序列最大值 / ref。单向趋势里两者都≈0，只有双向突发才显著。
   同时返回最佳事件点索引 at，供调用方只染那一小段、不染整秒。 */
function dipBounceOf(ys, ref, half) {
  const n = ys.length
  if (n < 5) return { b: 0, at: 0 }
  let dv = 0, du = 0, atV = 0, atU = 0
  for (let i = 1; i < n - 1; i++) {
    let pre = -Infinity, post = -Infinity, preLo = Infinity, postLo = Infinity
    const a = Math.max(0, i - half), b = Math.min(n, i + half + 1)
    for (let j = a; j < i; j++) { if (ys[j] > pre) pre = ys[j]; if (ys[j] < preLo) preLo = ys[j] }
    for (let j = i + 1; j < b; j++) { if (ys[j] > post) post = ys[j]; if (ys[j] < postLo) postLo = ys[j] }
    const v = Math.min(pre, post) - ys[i], u = ys[i] - Math.max(preLo, postLo)
    if (v > dv) { dv = v; atV = i }
    if (u > du) { du = u; atU = i }
  }
  return dv >= du ? { b: dv / Math.max(ref, 1e-6), at: atV }
                  : { b: du / Math.max(ref, 1e-6), at: atU }
}

/* ★ v30 单周期「2 秒观察 / 1 秒确认」滑窗分级（纯函数，录制期与关末共用同一口径）。
   fr 是时间单调的帧数组；fromIdx 用于录制期只算新增窗口（关末传 0 全量）。
   返回逐帧 marks/whys + 窗级统计；健康窗填 'pass'（标准绿），异常窗填 warn/bad。
   调用方一律用 rankMark 只升不降写回，所以不会出现忽绿忽橙闪烁。
   absOffset：录制期传观察窗起点的绝对帧号；仅当窗口含段起点(0) 且是急吸缓呼时，
   起始 U 型凹豁免才生效 —— 窗口滑过起始凹后不再豁免，避免放过后期错误。 */
function slideOneShotMarks(fr, modeKey, th, fromIdx, hzHint, absOffset) {
  const n = fr ? fr.length : 0
  const marks = new Array(n).fill('')
  const whys = new Array(n).fill('')
  const out = { marks, whys, winN: 0, badN: 0, warnN: 0, badFrac: 0, dipN: 0 }
  const hz = hzHint > 0 ? hzHint : EFF_HZ
  const OBS = Math.max(40, Math.round(th.slideObsMs / 1000 * hz))
  const STEP = Math.max(20, Math.round(th.slideStepMs / 1000 * hz))
  const SW = Math.max(3, Math.round(0.12 * hz))
  if (n < OBS + 20) return out
  const mode = MODES[modeKey] || MODES.slow_slow
  /* 减段内静息基线：与 analyze 口径一致（实测段起点基线跨 -0.46~+0.93kg） */
  const kg = fr.map(p => p.kg)
  const head = kg.slice(0, Math.max(10, Math.round(kg.length * 0.03))).sort((a, b) => a - b)
  const b0 = head[Math.floor(head.length / 2)] || 0
  const rawM = med3(fr.map(p => ({ t: p.t - fr[0].t, f: p.kg - b0, R: p.R })))
  const sm = smooth(rawM, SW)
  /* v32 短平滑通道：30ms，保留局部 250~400ms 的突发下冲/抖动（120ms 通道会削掉大半） */
  const smFast = smooth(rawM, Math.max(3, Math.round(0.030 * hz)))
  const fastY = smFast.map(p => p.f)
  const DIP_HALF = Math.max(8, Math.round(th.slideDipWinMs / 1000 * hz))
  let lo = Infinity, hi = -Infinity
  sm.forEach(p => { if (p.f < lo) lo = p.f; if (p.f > hi) hi = p.f })
  const ref = Math.max((hi - lo) / 2, 1e-3)
  const hyst = Math.max(ref * (mode.trendOnly ? 0.30 : 0.12), 2e-3)
  /* v33：急吸缓呼的起始内收是正向证据，不参与「掉下去又上去」类判据 */
  const exempt = (mode.allowHold && !absOffset) ? notchExemptCount(fastY, ref, hz, th) : 0
  const exemptWhy = '起始内收（腹部先往里收、力位掉到零线以下）：胸式急吸成立'

  /* 窗右端 i：观察 [i-OBS+1, i]，确认其中【较早的 STEP 帧】= [a, b]。
     i 允许越过末尾，把最后一秒也确认掉（关末补色）；sub 由 slice 自动 clamp。 */
  const start = Math.max(OBS - 1, fromIdx || 0)
  for (let i = start; i < n + STEP; i += STEP) {
    const a = Math.max(0, i - OBS + 1)
    const b = Math.min(n - 1, i - STEP + 1)
    /* v33：剔除起始凹帧后再算 turns / dip，凹本身不产生反转与回升量 */
    const effFrom = Math.max(a, exempt)
    const sub = sm.slice(effFrom, b + 1)
    if (sub.length < 20 && b + 1 - a >= 20) { out.winN++; for (let k = a; k <= b; k++) { marks[k] = 'pass'; whys[k] = exemptWhy }; continue }
    if (sub.length < 20) break
    const turns = findTurns(sub, hyst).length
    const dip = dipBounceOf(fastY.slice(effFrom, b + 1), ref, DIP_HALF)
    const bad = turns >= th.slideBadTurns
    const warn = turns >= th.slideWarnTurns
    const c = bad ? 'bad' : warn ? 'warn' : 'pass'
    const why = bad
      ? ('2s/1s 窗内趋势明显破坏：' + turns + ' 次方向反转')
      : warn ? ('2s/1s 窗内趋势不连续：' + turns + ' 次方向反转')
             : ''
    out.winN++
    if (bad) out.badN++
    else if (warn) out.warnN++
    for (let k = a; k <= b; k++) {
      if (k < exempt) { marks[k] = 'pass'; whys[k] = exemptWhy; continue }
      if (rankMark(c) > rankMark(marks[k])) { marks[k] = c; whys[k] = why }
    }
    /* v32 局部松/抖：只染事件点附近的那一小段（约 0.4s），不把整秒确认区染掉。
       单向缓呼沿没有回升，正常段的 bounce 很小；真正「掉下来又上去」才有。 */
    if (dip.b >= th.slideDipWarnN) {
      const dc = dip.b >= th.slideDipBadN ? 'bad' : 'warn'
      const dw = '局部掉下来又上去 / 抖了一下（回升量 ' + dip.b.toFixed(2) + 'ref，松了或抖了）'
      const center = effFrom + Math.min(Math.max(dip.at, 0), b - effFrom)
      const R = Math.max(10, Math.round(0.20 * hz))
      for (let k = Math.max(effFrom, center - R); k <= Math.min(b, center + R); k++) {
        if (rankMark(dc) > rankMark(marks[k])) { marks[k] = dc; whys[k] = dw }
      }
      out.dipN++
      /* dip 只染色、不进 badN/badFrac → 与 v31 idle 同口径：
         局部松一下是「这一小段不对」，不把整段动作结论升级成 err_B。 */
    }
  }
  out.badFrac = out.winN ? out.badN / out.winN : 0
  return out
}

/* 主判定 v17：纯趋势（无量纲相对量），返回三态 + 可导出的逐帧 phase/mark。
   targetHz 可选：急吸急呼弹窗选的「1 秒 N 次」，随 CSV 的 target_hz 列一起导出。 */
function analyze(frames, modeKey, ampRef, th, targetHz) {
  /* 局部分位数：不依赖核心段之外的工具函数，便于 ANALYSIS CORE 独立测试 */
  const pctlQ = (arr, p) => {
    if (!arr || !arr.length) return 0
    const a = arr.slice().sort((x, y) => x - y)
    return a[Math.min(a.length - 1, Math.floor(a.length * p))]
  }
  const mode = MODES[modeKey] || MODES.slow_slow
  const nF = frames ? frames.length : 0
  // 提前返回也必须带回等长的逐帧数组，否则 finishTrial 写 phase/mark 时长度对不上。
  const empty = {
    verdict: 'retry', detail: '', cycles: [], segments: [], phases: new Array(nF).fill(''),
    frameMarks: new Array(nF).fill(''), frameWhy: new Array(nF).fill(''),
    segList: [], segSummary: '', hz: 0, ampRef,
    minSegPts: 0, curvTrusted: false, smWinN: 0,
    cycHz: 0, typicalHz: 0, medInhDt: 0,
    nominalHz: 0, loLine: 0, winN: 0, winOkN: 0, winPassFrac: 0,
    winMedHz: 0, winHz: [], slideOK: true, exCollapse: null,
    idleN: 0, idleSec: 0
  }
  if (!frames || frames.length < 20) {
    empty.detail = '样本不足（<20 帧），先确认固件 320SPS 与 BLE 帧率'; return empty
  }
  if (mode.judge === false) {
    /* 歌唱状态不判对错，但把「突然缩一下肚子」那一次错误动作标出来（独立通道）。
       四关判定模式一律不走这里，缓吸急呼的有意急呼不会被误报。 */
    const kg0 = frames.map(p => p.kg)
    const b00 = pctlQ(kg0.slice(0, Math.max(10, Math.round(kg0.length * 0.03))), 0.5)
    const rw = frames.map(p => ({ t: p.t - frames[0].t, f: p.kg - b00, R: p.R }))
    const sp = rw.length > 1 ? (frames.length - 1) * 1000 / (frames[frames.length - 1].t - frames[0].t) : 0
    const col = detectCollapse(smooth(med3(rw), Math.max(3, Math.round(0.12 * sp))), sp, th)
    const marks = new Array(nF).fill(''), whys = new Array(nF).fill('')
    let sl = [], detail = '歌唱状态：只记录曲线，不判定'
    if (col) {
      const why = '突发塌陷：缩肚 / 没稳住鼓肚'
      for (let i = col.i0; i <= col.i1 && i < marks.length; i++) { marks[i] = 'bad'; whys[i] = why }
      sl = [{ n: 1, part: '塌陷', color: 'bad', why: why, t0: col.t0, t1: col.t1 }]
      detail = '歌唱状态只记录曲线；检出 1 次突发塌陷事件（缩肚 / 没稳住鼓肚）'
    }
    return Object.assign({}, empty, {
      verdict: 'free', detail: detail, segSummary: col ? '1 段突发塌陷事件' : '不判定模式',
      frameMarks: marks, frameWhy: whys, segList: sl
    })
  }

  const t0 = frames[0].t
  /* ★ 基线口径：减去段内静息基线（前 3% 中位）。
     实测段起点基线跨 -0.46~+0.93kg；用绝对 0kg 会让负坑/平线/正负占比整体失效，
     基线为正的段里负坑判据永不触发、基线为负的段又误报。 */
  const kgAll = frames.map(p => p.kg)
  const b0 = pctlQ(kgAll.slice(0, Math.max(10, Math.round(kgAll.length * 0.03))), 0.5)
  const raw = frames.map(p => ({ t: p.t - t0, f: p.kg - b0, R: p.R }))
  const spanMs = raw[raw.length - 1].t - raw[0].t
  const hz = spanMs > 0 ? (frames.length - 1) * 1000 / spanMs : 0
  const minHz = mode.highFreq ? th.hfAbsMinHz : 20
  if (hz < minHz) {
    empty.hz = hz
    empty.detail = '实测 ' + hz.toFixed(1) + 'Hz：采样率不足，快速吸呼会混叠。请确认固件 320SPS 与 BLE 连接；数据仍可导出'
    return empty
  }

  const rawM = med3(raw)
  const smWinN = Math.max(3, Math.round((mode.highFreq ? 0.030 : 0.12) * hz))
  const sm = smooth(rawM, smWinN)
  /* 单次动作不做 detrend：长段(20~50s)去趋势会把真实的缓吸缓呼扭曲，
     也改变 sr / notch 的口径，前面所有实测定标都按平滑通道做的。 */
  const oneShot = !!ONE_SHOT[modeKey]
  const det = oneShot ? sm : (mode.highFreq ? sm : detrend(sm))
  let lo = Infinity, hi = -Infinity
  det.forEach(p => { if (p.f < lo) lo = p.f; if (p.f > hi) hi = p.f })
  const ref = ampRef > 0 ? ampRef : Math.max((hi - lo) / 2, 1e-3)
  const hyst = Math.max(ref * (mode.trendOnly ? 0.30 : 0.12), 2e-3)

  /* ===== v17 切分分流 =====
     单次周期：全局主峰切吸/呼，强制 1 个周期（不再把一次呼吸里的抖动切成 2~6 个假周期）。
     多周期（急吸急呼）：保留迟滞切段，整段中位数/p75 才有意义。 */
  let gPk = 0
  det.forEach((p, i) => { if (p.f > det[gPk].f) gPk = i })
  let segs = []
  if (oneShot) {
    const fi = segFeatures(0, gPk, det, ref)
    const fe = segFeatures(gPk, det.length - 1, det, ref)
    if (fi) segs.push(Object.assign({ kind: 'inhale' }, fi))
    if (fe) segs.push(Object.assign({ kind: 'exhale' }, fe))
  } else {
    const turns = findTurns(det, hyst)
    if (turns.length && turns[0].kind === 'peak') {
      turns.unshift({ i: 0, t: det[0].t, f: det[0].f, kind: 'valley' })
    }
    if (turns.length && turns[turns.length - 1].kind === 'peak') {
      const last = det.length - 1
      turns.push({ i: last, t: det[last].t, f: det[last].f, kind: 'valley' })
    }
    // 迟滞/段幅值都相对整段自身 ref：不锁死力的大小
    segs = buildSegments(turns).map(s => {
      const f = segFeatures(s.i0, s.i1, det, ref)
      return f ? Object.assign({}, s, f) : null
    }).filter(Boolean).filter(s => s.amp >= th.minAmpRatio * ref)
  }

  const phases = new Array(frames.length).fill('')
  segs.forEach(s => {
    for (let i = s.i0; i <= s.i1 && i < phases.length; i++) phases[i] = s.kind
  })
  const cycles = []
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i].kind === 'inhale' && segs[i + 1].kind === 'exhale') {
      cycles.push({ inh: segs[i], exh: segs[i + 1] })
    }
  }

  /* 起始 U 型凹：胸式吸那一瞬腹部先往里收，再猛鼓起 → 急吸缓呼的正向标志。
     凹深/回升全相对自身 ref，凹宽 ≤900ms 是突发动作的形态尺度。 */
  const notch = (function () {
    const lim = Math.min(det.length, Math.round(det.length * 0.25))
    let iN = 0, nMin = Infinity
    for (let i = 0; i < lim; i++) if (det[i].f < nMin) { nMin = det[i].f; iN = i }
    return {
      depthN: (det[0].f - nMin) / ref,
      widthMs: det[iN].t - det[0].t,
      riseN: (det[gPk].f - nMin) / ref
    }
  })()
  const notchOK = oneShot && notch.depthN >= th.notchMinN &&
                  notch.widthMs <= th.notchMaxMs && notch.riseN >= th.notchRiseMinN

  /* ★ v29 单周期「乱动」校验：全局主峰强制切分只认一组吸/呼，
     会把「反复鼓收」平滑成一条看似单向的沿、mono 仍然很高 → 旧版判 pass 全绿。
     这里补数迟滞转折点（hyst 相对自身 ref），多次反转即不是一次完整呼吸。
     只做校验与染色，不改动切分本身，保证 v17 起的全部实测定标口径不变。 */
  const turnChk = oneShot ? findTurns(det, hyst) : []
  const turnPeaks = turnChk.filter(t => t.kind === 'peak').length
  const multiTurn = oneShot && (turnChk.length > th.oneShotTurnsMax || turnPeaks > th.oneShotPeaksMax)
  const multiWhy = '检测到 ' + turnChk.length + ' 次方向反转 / ' + turnPeaks +
    ' 个峰：是反复鼓收，不是一次完整的' + mode.label

  /* p25 点数：与力大小无关，只判「这个节奏下每沿还剩几个点」 */
  const ptsArr = segs.map(s => s.i1 - s.i0 + 1).sort((a, b) => a - b)
  const minSegPts = ptsArr.length ? pctlQ(ptsArr, 0.25) : 0
  const curvTrusted = minSegPts >= th.minPtsPerSeg
  if (mode.highFreq && segs.length >= 2 && minSegPts < th.absMinPtsPerSeg) {
    empty.hz = hz; empty.minSegPts = minSegPts
    empty.detail = '实测 ' + hz.toFixed(0) + 'Hz，但每个吸/呼沿只剩 ' + minSegPts +
      ' 点（<' + th.absMinPtsPerSeg + '），有混叠风险：请降低到 1 秒 2~3 次，或确认固件 320SPS / BLE。数据仍可导出'
    return empty
  }
  const hzNote = (mode.highFreq && segs.length)
    ? (' · 实测 ' + hz.toFixed(0) + 'Hz / 最短沿 ' + minSegPts + ' 点' +
       (curvTrusted ? '' : '（点数偏少，本档只判趋势与次数，曲率类判据不采信）'))
    : ''

  /* ===== 趋势量：全部无量纲相对量，不含 kg / ms / 绝对斜率 ===== */
  const TR = cycles.map(c => {
    const a = c.inh, b = c.exh
    return {
      sr: a.slopeN / Math.max(b.slopeN, 1e-6),      // 吸/呼相对速率比
      tr: a.T / Math.max(b.T, 1),                  // 时长比
      rise: a.riseT / Math.max(a.T, 1),            // 上升沿占比（快吸后停顿）
      monoI: a.mono, monoE: b.mono,
      t50: b.t50, curv: Math.min(b.curvRatio, 99),
      drop: (b.curvRatio >= th.curvLooseMin || b.t50 < th.t50PassMin),  // 一口气放掉
      passive: b.curvRatio > th.curvPassMax                              // 回缩偏被动
    }
  })
  const GM = f => pctlQ(TR.map(f), 0.5)
  const G = {
    sr: GM(x => x.sr), tr: GM(x => x.tr), rise: GM(x => x.rise),
    monoI: GM(x => x.monoI), monoE: GM(x => x.monoE),
    t50: GM(x => x.t50), curv: GM(x => x.curv)
  }
  const badDropFrac = TR.length ? TR.filter(x => x.drop).length / TR.length : 0
  const curvP75 = pctlQ(TR.map(x => x.curv), 0.75)
  const t50P25 = pctlQ(TR.map(x => x.t50), 0.25)
  const cycHz = spanMs > 0 ? cycles.length / (spanMs / 1000) : 0
  /* v18 节奏口径澄清：typicalHz = 吸段起点间隔中位数的倒数（典型局部速率）。
     cycHz 是整段平均，会把中途停顿/减速摊进去；两者差值就是「有没有掉速」。
     判定只用 cycHz —— 换成 typicalHz 会掩盖学生中途停了，反而失真。
     放宽迟滞 24 倍的灵敏度扫描证明峰谷没有漏检，差值是真实动作，不是检测问题。 */
  const inhStarts = segs.filter(s2 => s2.kind === 'inhale').map(s2 => s2.t0)
  const inhDts = inhStarts.slice(1).map((tt, i2) => tt - inhStarts[i2])
  const medInhDt = inhDts.length ? pctlQ(inhDts, 0.5) : 0
  const typicalHz = medInhDt > 0 ? 1000 / medInhDt : 0
  /* ★ v19 节奏滑窗：2s 观察 / 1s 确认，窗内吸起点间隔中位数的倒数。
     用切段后的 inhale 起点，不用 prominence 裸峰 —— 低档裸峰会把沿内抖动数成峰
     （2 次档裸峰间隔 284ms≈3.5Hz，与标签 2Hz 对不上），吸起点间隔才稳定。 */
  const winObs = th.freqWinObsMs, winStep = th.freqWinStepMs
  const nominalHz = Math.max(0, targetHz - th.freqSlack)
  const loLine = Math.max(0, nominalHz - th.freqCountTol)   // 上限不设
  const winHz = []
  if (targetHz > 0 && inhStarts.length > th.freqWinMinDt) {
    for (let wt = winObs; wt <= spanMs; wt += winStep) {
      const inWin = inhStarts.filter(x => x >= wt - winObs && x < wt)
      const dts = inWin.slice(1).map((x, i3) => x - inWin[i3])
      if (dts.length >= th.freqWinMinDt) {
        const m = pctlQ(dts, 0.5)
        if (m > 0) winHz.push(1000 / m)
      }
    }
  }
  const winN = winHz.length
  const winOkN = winHz.filter(v => v >= loLine).length
  const winPassFrac = winN ? winOkN / winN : 0
  const winMedHz = winN ? pctlQ(winHz, 0.5) : 0
  /* 有效窗为 0（段太短 / 周期极少）→ 回退整段口径，避免误判 */
  const slideOK = winN ? (winPassFrac >= th.freqWinPassFrac)
                       : (cycHz >= loLine)

  /* ★ v20 缓呼突发缩肚：只在缓缓/急缓两关、且单次周期切分下启用。
     缓吸急呼的有意急呼与塌陷同构，快吸急呼是多周期，两者都不走这里。 */
  const exCol = (oneShot && (mode.trendOnly || mode.allowHold) && cycles.length)
    ? detectExhaleCollapse(det, cycles[0].inh, cycles[0].exh, hz, th) : null
  const exWhy = '呼相突发塌陷：缓呼中突然缩肚（腹部内收），本关不通过'

  /* 整段趋势判定：中位数代表「这一整段在做什么」，不逐周期踩绝对线 */
  let tv = 'retry', tw = ''
  if (!cycles.length) {
    tv = 'retry'
    tw = '切不出完整呼吸周期：检查是否忘记点「开始记录」，或动作幅度太小'
  } else if (mode.trendOnly) {
    if (exCol) { tv = 'err_A'; tw = exWhy
    } else if (G.monoI < th.trendMonoMinI || G.monoE < th.trendMonoMinE) {
      tw = '趋势不连续（吸/呼单调比 ' + G.monoI.toFixed(2) + '/' + G.monoE.toFixed(2) + '）'
    } else if (cycHz > th.cycSlowMax) {
      tw = '节奏不够缓（实测约 ' + cycHz.toFixed(2) + ' 次/秒），这一关越慢越好'
    } else { tv = 'pass'; tw = '整段趋势持续、节奏极缓，越慢越好' }
  } else if (mode.allowHold) {
    if (exCol) { tv = 'err_A'; tw = exWhy
    } else if (!notchOK) {
      /* v33：胸式急吸时腹部必须先往里收（力位掉到零线以下再猛鼓起）。
         没这个起始内收，就不是这一关要的急吸 —— 不能因为趋势平缓而放行。 */
      tv = 'err_A'
      tw = '没检出起始 U 型凹：胸式急吸时腹部没有先内收（力位没掉下去再猛鼓起），这关的急吸不成立'
    } else if (G.monoI < th.trendMonoMinI) {
      tw = '吸相趋势不连续（单调比 ' + G.monoI.toFixed(2) + '）'
    } else if (G.sr < th.srFastSlowMin && G.rise > th.riseHoldMax) {
      tw = '吸相没有明显快于呼相（速率比 ' + G.sr.toFixed(2) + '、上升沿占比 ' + G.rise.toFixed(2) + '）'
    } else if (cycHz > th.cycFastSlowMax) {
      tw = '节奏偏快（实测约 ' + cycHz.toFixed(2) + ' 次/秒），不像急吸缓呼'
    } else { tv = 'pass'; tw = '检出起始 U 型凹（腹部先内收再猛鼓起）+ 陡升：急吸成立；吸完何时起呼由学生决定' }
  } else if (modeKey === 'slow_fast') {
    if (G.sr > th.srSlowFastMax || G.tr < th.trSlowFastMin) {
      tw = '呼相没有明显快于吸相（速率比 ' + G.sr.toFixed(2) + '、时长比 ' + G.tr.toFixed(2) + '）'
    } else if (G.monoE < th.trendMonoMinEFast) {
      tw = '呼相趋势不连续（单调比 ' + G.monoE.toFixed(2) + '）'
    } else if (cycHz > th.cycSlowFastMax) {
      tw = '节奏偏快（实测约 ' + cycHz.toFixed(2) + ' 次/秒）'
    } else { tv = 'pass'; tw = '吸缓呼急的相对趋势成立' }
  } else if (mode.chest) {
    const nNeg = cycles.filter(c => c.neg).length
    tv = nNeg ? 'pass' : 'err_A'
    tw = nNeg ? '负坑→过零→正峰→缓降平台，四段齐备' : '没做出胸式吸的负坑（腹部没往里收）'
  } else if (mode.support) {
    if (targetHz > 0 && !slideOK) {
      tw = '节奏滑窗仅 ' + winOkN + '/' + winN + ' 窗达标（' + Math.round(winPassFrac * 100) +
           '%），目标 1秒' + targetHz + '次需 ≥' + Math.round(th.freqWinPassFrac * 100) +
           '% 窗达到 ' + loLine.toFixed(1) + ' 次/秒'
    } else if (G.sr < th.srBalancedMin || G.sr > th.srBalancedMax) {
      tw = '吸呼速率失衡（比值 ' + G.sr.toFixed(2) + '）'
    } else if (badDropFrac > th.badDropFracMax) {
      tv = 'err_B'; tw = '一口气放掉的周期占 ' + Math.round(badDropFrac * 100) + '%，缺少腹肌外顶对抗'
    } else if (curvP75 > th.curvErrBP75) {
      tv = 'err_B'; tw = '整段回缩都偏被动（呼段头尾斜率比 p75 ' + curvP75.toFixed(2) + '），吐气时腰腹没往外顶'
    } else if (!curvTrusted) {
      tv = 'pass'; tw = '已检出快速吸呼变化；本档点数偏少，只判趋势与次数'
    } else if (curvP75 > th.curvLooseMin || t50P25 < th.t50PassMin) {
      tw = '支撑趋势整体偏被动，再试着「吐气时腰腹继续往外撑」'
    } else { tv = 'pass'; tw = '吸呼均衡、节奏达标、支撑形状一致' }
  } else {
    tv = 'pass'; tw = '吸呼缓急的相对趋势成立'
  }
  /* v29：多次反转优先于一切趋势判据 —— 动作结构不对，谈不上缓急趋势 */
  if (multiTurn) { tv = 'err_B'; tw = multiWhy }

  let pass = 0, errA = 0, errB = 0, retry = 0
  const notes = []
  const frameMarks = new Array(frames.length).fill('')
  const frameWhy = new Array(frames.length).fill('')
  const segList = []
  const fill = (i0, i1, color, why) => {
    for (let i = Math.max(0, i0); i <= i1 && i < frameMarks.length; i++) {
      frameMarks[i] = color; frameWhy[i] = why || ''
    }
  }
  const OK = { c: 'pass', w: '' }
  const WARN = w => ({ c: 'warn', w })
  const BAD = w => ({ c: 'bad', w })

  /* ===== 逐段染色：与整段同源的趋势判据，只标「哪里不对」，不否决整段 ===== */
  cycles.forEach((c, ci) => {
    const inh = c.inh, exh = c.exh, T = TR[ci]
    const cycMs = ci > 0 ? (inh.t0 - cycles[ci - 1].inh.t0) : (inh.T + exh.T)
    const backMs = Math.min(350, th.negMaxMs, Math.max(40, cycMs * 0.35))
    const neg = detectNeg(rawM, inh.t0 - backMs, inh.t0, ref, th)

    // 平线检测走原始通道，判据相对自身 ref（不是 kg）
    let loF = Infinity, hiF = -Infinity
    rawM.forEach(p => {
      if (p.t < exh.t0 || p.t > exh.t1) return
      if (p.f < loF) loF = p.f
      if (p.f > hiF) hiF = p.f
    })
    const spanF = isFinite(loF) && isFinite(hiF) ? hiF - loF : 0
    const flat = spanF < th.minAmpRatio * ref || exh.amp < th.minAmpRatio * ref

    let v = 'retry', why = ''
    let inhM = OK, exhM = OK

    if (mode.chest) {
      const after = det.filter(p => p.t > (neg ? neg.t : inh.t0) && p.t <= inh.t1)
      const peakF = after.length ? Math.max.apply(null, after.map(p => p.f)) : -Infinity
      const reboundMs = neg ? inh.t1 - neg.t : Infinity
      const hasRebound = neg && peakF > 0.1 * ref && reboundMs <= th.reboundMaxMs
      const hasPlatform = exh.T >= th.platformRatioMin * cycMs && exh.curvRatio <= th.curvLooseMin
      if (!neg) { v = 'err_A'; why = '没做出胸式吸的负坑（腹部没往里收）'; inhM = BAD('没做出胸式吸的负坑') }
      else if (!hasRebound) { v = 'err_B'; why = '顶回来了但没建立腹式正峰 / 回升太慢'; inhM = BAD('回升太慢，没建立腹式正峰') }
      else if (!hasPlatform) { v = 'err_B'; why = '顶回来了但没撑住（气一下放掉）'; exhM = BAD('没撑住，气一下放掉') }
      else { v = 'pass'; why = '负坑→过零→正峰→缓降平台，四段齐备' }
    } else if (flat && mode.allowHold) {
      v = 'retry'; why = '呼相几乎是平的：可能还在自行选择起音时机（本关停顿不算错）'
      exhM = WARN('等待起音中（停顿不算错）')
    } else if (flat) {
      v = 'err_A'; why = '呼相几乎是平线：没真正呼出来（憋气）'
      exhM = BAD('憋气：没真正呼出来')
    } else if (mode.trendOnly) {
      if (T.monoI < th.trendMonoMinI || T.monoE < th.trendMonoMinE) {
        why = '趋势不连续（吸/呼单调比 ' + T.monoI.toFixed(2) + '/' + T.monoE.toFixed(2) + '）'
        if (T.monoI < th.trendMonoMinI) inhM = WARN('吸相趋势不连续')
        if (T.monoE < th.trendMonoMinE) exhM = WARN('呼相趋势不连续')
      } else if (neg) { v = 'err_A'; why = '吸相出现负坑（耸肩/胸式吸）'; inhM = BAD('耸肩/胸式吸，这关要求腹式') }
      else { v = 'pass'; why = '吸呼趋势持续、平缓' }
    } else if (mode.allowHold) {
      /* v33：这一关的「负坑」是胸式急吸腹部内收的正向证据，不判耸肩/胸式吸错误。
         呼相的突发塌陷仍由 exCol 单独抓，两者互不冲突。 */
      if (T.monoI < th.trendMonoMinI) { why = '吸相趋势不连续'; inhM = WARN('吸相趋势不连续') }
      else if (T.sr < th.srFastSlowMin && T.rise > th.riseHoldMax) {
        why = '吸相没有明显快于呼相'; inhM = WARN('吸相不够快')
      } else { v = 'pass'; why = neg ? '起始内收 + 猛吸趋势成立（胸式急吸）' : '猛吸趋势成立' }
    } else if (modeKey === 'slow_fast') {
      if (T.sr > th.srSlowFastMax || T.tr < th.trSlowFastMin) {
        why = '呼相没有明显快于吸相'; exhM = WARN('呼相不够快')
      } else if (T.monoE < th.trendMonoMinEFast) { why = '呼相趋势不连续'; exhM = WARN('呼相趋势不连续') }
      else if (neg) { v = 'err_A'; why = '吸相出现负坑（耸肩/胸式吸）'; inhM = BAD('耸肩/胸式吸，这关要求腹式') }
      else { v = 'pass'; why = '吸缓呼急的相对趋势成立' }
    } else if (mode.support) {
      if (T.sr < th.srBalancedMin || T.sr > th.srBalancedMax) {
        why = '吸呼速率失衡'; if (T.sr < th.srBalancedMin) inhM = WARN('吸相偏慢'); else exhM = WARN('呼相偏慢')
      } else if (neg) { v = 'err_A'; why = '吸相出现负坑：这关要求纯腹式快吸'; inhM = BAD('吸相出现胸式负坑') }
      else if (!curvTrusted) { v = 'pass'; why = '已检出这一次快速吸呼变化；本档点数偏少，只判趋势与次数' }
      else if (T.drop) { v = 'err_B'; why = '一口气放掉（前快后慢、砸到底），缺少腹肌外顶对抗'; exhM = BAD('一口气放掉，缺少腹肌外顶对抗') }
      else if (T.passive) { v = 'retry'; why = '回缩仍偏被动，再试着「吐气时腰腹继续往外撑」'; exhM = WARN('回缩仍偏被动，再往外撑一点') }
      else { v = 'pass'; why = '降得匀、留得住，支撑把回缩拖慢了' }
    } else {
      if (neg) { v = 'err_A'; why = '吸相出现负坑（耸肩/胸式吸）'; inhM = BAD('耸肩/胸式吸，这关要求腹式') }
      else { v = 'pass'; why = '吸呼缓急均符合该模式' }
    }

    /* v20：呼相突发缩肚 → 整关判 err_A，但只把塌陷窗口染红：
       前面正常的缓呼保持原色，老师能一眼看出「哪里突然缩了一下」。 */
    const exHit = exCol && exCol.t0 >= exh.t0 && exCol.t0 <= exh.t1
    if (exHit) {
      v = 'err_A'; why = '呼相突发塌陷：缓呼中突然缩肚（腹部内收）'
      c.exCollapse = exCol
    }
    fill(inh.i0, inh.i1, inhM.c, inhM.w)
    fill(exh.i0, exh.i1, exhM.c, exhM.w)
    /* v33：没做出起始内收 → 只把「应该出现凹」的起始窗口标黄，不染整段吸相。
       凹宽上限 900ms 是突发动作形态尺度，不锁力的大小。 */
    if (mode.allowHold && !notchOK && !exHit) {
      const limI = Math.min(frameMarks.length - 1, Math.round(th.notchMaxMs / 1000 * hz))
      const w0 = '没检出起始 U 型凹：胸式急吸时腹部没有先往里收'
      fill(0, limI, 'warn', w0)
      segList.push({ n: 1, part: '吸·起始', color: 'warn', why: w0,
        t0: 0, t1: limI / Math.max(hz, 1) * 1000 })
      notes.push(w0)
    }
    if (exHit) fill(exCol.i0, exCol.i1, 'bad', '突发塌陷：缩肚')
    if (neg && !mode.chest && !mode.allowHold) {
      const ni = rawM.findIndex(p => p.t >= neg.t)
      if (ni >= 0) {
        const half = Math.max(1, Math.round((neg.width / 2) * hz / 1000))
        fill(ni - half, ni + half, 'bad', '胸式吸负坑')
      }
    }
    if (inhM.c !== 'pass') segList.push({ n: ci + 1, part: '吸', color: inhM.c, why: inhM.w, t0: inh.t0, t1: inh.t1 })
    if (exhM.c !== 'pass') segList.push({ n: ci + 1, part: '呼', color: exhM.c, why: exhM.w, t0: exh.t0, t1: exh.t1 })
    if (exHit) segList.push({ n: ci + 1, part: '呼·塌陷', color: 'bad',
      why: '突发塌陷：缩肚', t0: exCol.t0, t1: exCol.t1 })

    c.verdict = v; c.why = why; c.neg = neg
    c.inhM = inhM; c.exhM = exhM
    if (v === 'pass') pass++
    else if (v === 'err_A') errA++
    else if (v === 'err_B') errB++
    else retry++
    if (why) notes.push(why)
  })

  /* ★ v29 乱动染色：从第 2 个峰起标待改进（只覆盖 pass / 未判定，不抹掉已有 bad），
     老师能一眼看出「从哪一刻开始变成反复鼓收」；segList 同步给一条可跳转条目。 */
  if (multiTurn) {
    const pk2 = turnChk.filter(t => t.kind === 'peak')[1]
    const fromI = pk2 ? pk2.i : 0
    for (let i = Math.max(0, fromI); i < frameMarks.length; i++) {
      if (frameMarks[i] !== 'bad') { frameMarks[i] = 'warn'; frameWhy[i] = multiWhy }
    }
    segList.push({ n: 1, part: '全程', color: 'warn', why: multiWhy,
      t0: det[Math.min(fromI, det.length - 1)].t, t1: det[det.length - 1].t })
    notes.push(multiWhy)
  }

  /* 整段 verdict 由趋势中位数决定；逐周期一致性只做「明显背离」保护，不再逐周期踩线 */
  let verdict = tv, detail = tw

  /* ★ v30：单周期档用「2 秒观察 / 1 秒确认」滑窗重判逐帧颜色，并按红窗比例升级整段结论。
     整段趋势中位数只回答「这一整段大致在做什么」，回答不了「哪一秒崩了」；
     滑窗把局部破坏单独标出来，两者叠加、只升不降。 */
  let slide = null
  if (oneShot && cycles.length) {
    slide = slideOneShotMarks(frames, modeKey, th, 0, hz, 0)
    slide.marks.forEach((c, i) => {
      if (rankMark(c) > rankMark(frameMarks[i])) { frameMarks[i] = c; frameWhy[i] = slide.whys[i] || '' }
    })
    if (slide.badFrac > th.slideVerdictBadFrac && verdict !== 'err_A') {
      verdict = 'err_B'
      detail = '2秒观察/1秒确认：' + slide.badN + '/' + slide.winN + ' 窗趋势明显破坏（' +
        Math.round(slide.badFrac * 100) + '%），不是一次稳定的' + mode.label + ' · ' + detail
    }
  }
  if (tv === 'pass' && cycles.length && pass / cycles.length < th.minPassFrac) {
    verdict = 'retry'
    detail = '整段趋势达标，但只有 ' + pass + '/' + cycles.length + ' 个周期跟得上 · ' + tw
  }
  if (cycles.length) detail += ' · ' + pass + '/' + cycles.length + ' 个周期合格'
  // err_B / err_A 的逐段归因补进 detail，便于老师直接看到坏在哪一段
  if (verdict === 'retry' && errB > 0) {
    detail += ' · ' + (notes.find(n => n.indexOf('放掉') >= 0 || n.indexOf('撑住') >= 0) || notes[0] || '')
  } else if (verdict === 'retry' && errA > 0) {
    detail += ' · ' + (notes.find(n => n.indexOf('负坑') >= 0 || n.indexOf('平线') >= 0) || notes[0] || '')
  }
  if (hzNote) detail += hzNote
  /* 节奏：滑窗达标率为主判据，整段平均 / 典型间隔只做展示，绝不要求 ±25% 对齐 */
  if (mode.highFreq && targetHz > 0 && cycHz > 0) {
    detail += ' · 目标 1秒' + targetHz + '次 / 名义线 ' + nominalHz.toFixed(1) +
      ' / 下限 ' + loLine.toFixed(1) + '（上限不设）'
    if (winN) {
      detail += ' · 2s观察1s确认：' + winOkN + '/' + winN + ' 窗达标（' +
        Math.round(winPassFrac * 100) + '%），窗频中位 ' + winMedHz.toFixed(1) + ' 次/秒' +
        (slideOK ? '（节奏符合档位）' : '（节奏偏差过大：达标窗不足，本次不判通过）')
    } else {
      detail += ' · 有效窗不足，回退整段 ' + cycHz.toFixed(1) + ' 次/秒'
    }
    detail += ' · 整段平均 ' + cycHz.toFixed(1) + ' 次/秒'
    if (typicalHz > 0) {
      detail += ' · 典型间隔 ' + medInhDt.toFixed(0) + 'ms（≈' + typicalHz.toFixed(1) + ' 次/秒）'
      const drop = typicalHz - cycHz
      if (drop > 0.6) detail += '，中途掉速约 ' + drop.toFixed(1) + ' 次/秒'
    }
    notes.push('目标档位 1秒' + targetHz + '次 / 滑窗 ' + winOkN + '/' + winN +
               ' / 窗频中位 ' + winMedHz.toFixed(1) + ' 次/秒 / 整段 ' + cycHz.toFixed(1) + ' 次/秒')
  } else if (mode.highFreq && cycHz > 0) {
    detail += ' · 实测约 ' + cycHz.toFixed(1) + ' 次/秒'
  }
  if (exCol) {
    detail += ' · 呼相突发塌陷 ' + exCol.dropMs.toFixed(0) + 'ms 内降 ' +
      exCol.dropN.toFixed(2) + '×吸相幅值（疑似突然缩肚）'
    notes.push('呼相突发塌陷：缓呼中突然缩肚')
  }
  detail += ' · 吸/呼速率比 ' + G.sr.toFixed(2) + ' · 单调比 ' + G.monoI.toFixed(2) + '/' + G.monoE.toFixed(2)
  if (slide && slide.winN) detail += ' · 2s观察1s确认 ' + slide.winN + ' 窗（' +
    slide.badN + ' 红 / ' + slide.warnN + ' 橙' +
    (slide.dipN ? '，其中 ' + slide.dipN + ' 窗检出局部松/抖' : '') + '）'
  if (oneShot) detail += ' · ' + (notchOK
    ? ('起始 U 型凹 ' + notch.depthN.toFixed(2) + 'ref/' + notch.widthMs.toFixed(0) + 'ms（急吸标志，本关必需）')
    : '未检出起始 U 型凹')

  /* ★ v31：动作已结束/放松的区间独立标红，覆盖所有判定模式。
     不计入 badN / slideBadFrac / segList，也不改 verdict ——
     「做完动作后放松几秒才点结束」不是动作做错，只是这段没在做动作；
     但曲线要红，且整段趋势判定不该再被这段尾巴稀释。 */
  const idle = idleWindowMarks(frames, th, hz, 0)
  idle.marks.forEach((c, i) => {
    if (rankMark(c) > rankMark(frameMarks[i])) { frameMarks[i] = c; frameWhy[i] = idle.whys[i] || '' }
  })
  if (idle.idleN) detail += ' · ' + idle.idleSec.toFixed(0) + ' 秒未在做动作（已标红，不计入动作判定）'

  const segSummary = cycles.length
    ? ((oneShot ? '1 次呼吸' : (cycles.length + ' 个周期')) + ' · ' +
       segList.filter(s => s.color === 'bad').length + ' 段不标准 · ' +
       segList.filter(s => s.color === 'warn').length + ' 段待改进')
    : (segList.length ? segList.length + ' 段不标准' : '未切出有效周期')

  return {
    verdict, detail, cycles, segments: segs, phases,
    frameMarks, frameWhy, segList, segSummary, hz, ampRef: ref, notes,
    minSegPts, curvTrusted, smWinN, cycHz, typicalHz, medInhDt,
    nominalHz, loLine, winN, winOkN, winPassFrac, winMedHz, winHz, slideOK, exCollapse: exCol,
    multiTurn, turnCount: turnChk.length, turnPeaks,
    slideN: slide ? slide.winN : 0, slideBadN: slide ? slide.badN : 0,
    slideWarnN: slide ? slide.warnN : 0, slideBadFrac: slide ? slide.badFrac : 0,
    slideDipN: slide ? slide.dipN : 0,
    idleN: idle.idleN, idleSec: idle.idleSec
  }
}

/* 个体校准：从一段静息呼吸里取峰谷幅值中位数 */
function calibrateAmp(frames, ampRefOld) {
  if (!frames || frames.length < 20) return { ampRef: ampRefOld, cycles: 0 }
  const t0 = frames[0].t
  const raw = frames.map(p => ({ t: p.t - t0, f: p.kg, R: p.R }))
  const span = raw[raw.length - 1].t - raw[0].t
  const hz = span > 0 ? (frames.length - 1) * 1000 / span : 0
  const det = detrend(smooth(raw, Math.max(3, Math.round(0.12 * Math.max(hz, 10)))))
  let lo = Infinity, hi = -Infinity
  det.forEach(p => { if (p.f < lo) lo = p.f; if (p.f > hi) hi = p.f })
  const provisional = Math.max((hi - lo) / 2, 1e-3)
  const turns = findTurns(det, provisional * 0.12)
  const segs = buildSegments(turns).map(s => segFeatures(s.i0, s.i1, det, provisional)).filter(Boolean)
  const amps = segs.filter(s => s.amp > provisional * 0.3).map(s => s.amp)
  if (!amps.length) return { ampRef: ampRefOld, cycles: 0 }
  return { ampRef: med(amps), cycles: Math.floor(segs.length / 2) }
}
/* ===== END ANALYSIS CORE ===== */

function axisLab(v) {
  const a = Math.abs(v)
  if (a >= 1000000) return (v / 1000000).toFixed(1) + 'M'
  if (a >= 10000) return (v / 1000).toFixed(0) + 'k'
  return String(Math.round(v))
}

/* 逐段染色配色：绿=标准 / 橙=待改进 / 红=不标准 / 墨绿灰=未判定 */
const MARK_COLOR = { pass: '#5f9e73', warn: '#e0a24f', bad: '#e05a4f', '': '#7a9a8f' }
const MARK_FILL  = {
  pass: 'rgba(95,158,115,.10)',
  warn: 'rgba(224,162,79,.14)',
  bad:  'rgba(224,90,79,.16)',
  '':   'rgba(63,111,112,.12)'
}

/* ---- 本地采样基准：采样模式把「段特征」按 mode 累积，监测时给一个偏差参考 ----
   注意：基准只作提示，不替换 TH 判定，避免两套标准打架。 */
const BASE_FIELDS = ['T_in', 'T_ex', 'slopeIn', 'slopeEx', 't50Ex', 'curvEx']
function featuresOfCycles(a) {
  const out = []
  a.cycles.forEach(c => {
    const i = c.inh, e = c.exh
    if (!i || !e) return
    out.push({
      T_in: i.T, T_ex: e.T,
      slopeIn: i.slopeN, slopeEx: e.slopeN,
      t50Ex: e.t50, curvEx: Math.min(e.curvRatio, 99)
    })
  })
  return out
}
function readBaseline() {
  try { return wx.getStorageSync(BASE_KEY) || {} } catch (e) { return {} }
}
function mergeBaseline(store, modeKey, feats) {
  if (!feats.length) return store
  const cur = store[modeKey] || { n: 0, sum: {}, med: {} }
  const sum = Object.assign({}, cur.sum)
  feats.forEach(f => BASE_FIELDS.forEach(k => { sum[k] = (sum[k] || 0) + (Number(f[k]) || 0) }))
  const n = cur.n + feats.length
  const medv = {}
  BASE_FIELDS.forEach(k => { medv[k] = sum[k] / n })
  const next = Object.assign({}, store)
  next[modeKey] = { n, sum, med: medv }
  try { wx.setStorageSync(BASE_KEY, next) } catch (e) {}
  return next
}
/* 当前段特征相对本地基准的平均偏差（%），无基准返回 null */
function baselineDeviation(store, modeKey, a) {
  const b = store[modeKey]
  if (!b || !b.med || !a.cycles.length) return null
  const feats = featuresOfCycles(a)
  if (!feats.length) return null
  let acc = 0, cnt = 0
  feats.forEach(f => {
    BASE_FIELDS.forEach(k => {
      const ref = Math.abs(b.med[k] || 0)
      if (ref < 1e-6) return
      acc += Math.abs((f[k] || 0) - b.med[k]) / ref
      cnt++
    })
  })
  return cnt ? { pct: Math.round(acc / cnt * 100), n: b.n } : null
}


/* ═══════════════════ v34 唱法判定 · 音频分析工具层 ═══════════════════
   与呼吸判定内核完全隔离：这里只处理麦克风 PCM，不改 analyze / TH / CSV。 */

/* ★ v77 按【素材原生采样率 / 位深】分析，不重采样、不改位深：
     - 录音：RecorderManager 用 sampleRate 48000（官方合法值，pc 端不支持该参数），
       onFrameRecorded 的 frameBuffer 固定 16bit 小端 PCM（平台限制，无 24bit 选项）
       → 录音素材规格 = 48kHz / 16bit。
     - 上传：parseWav 读出文件自己的 sr 与 bits（16/24/32bit int 或 32bit float），
       全链路按该规格跑，落盘素材 wav 也写成同规格。
     - 逐文件规格经 _vpCfg(sr, bits) 贯穿：F_MAX = sr/2（Nyquist）、binHz = sr/FFT_N。
       所以 48k/24bit 上传 → F_MAX 24000 / binHz 23.4375；
       44.1k/16bit → F_MAX 22050 / binHz 21.533；8k/16bit → F_MAX 4000 / binHz 3.906。
     - 缺省常量只作「录音默认 / 回退」，绝不再用来覆盖已识别的素材规格。
   ★ 不用 mp3：onFrameRecorded 在 mp3 下给的是压缩帧，取不回 PCM，做不了 FFT。
   ⚠ 不同规格的谱矩阵不是同一口径，旧表按 judge_version / sampleRate / fMax_Hz 分组，不能混算。 */
const AUDIO_CFG = {
  sampleRate: 48000, channels: 1, frameSize: 4, format: 'PCM',
  recordBitDepth: 16,       // 微信录音帧平台固定 16bit（不是目标位深，只是事实）
  FFT_N: 2048,             // 窗长随 sr 变：48k 下 42.67ms / binHz 23.4375Hz
  /* ★ v56 密度重分配（不是全局加密）：低频再×5、高频÷5，相对 v55。
     幂律 u=(k/K)^skew 的局部密度比最多 (F_MAX/F_MIN)^((s-1)/s)，s>0 时指数<1，
     做不到「低频×5 同时高频÷5」的 25 倍相对变化，所以换 γ 型频率轴：
       每 octave 频带数 ∝ f^-γ  ⇒  f(k) = [F_MIN^-γ - (k/K)(F_MIN^-γ - F_MAX^-γ)]^(-1/γ)
     γ=0.95、K=3072 时两端同时命中：160Hz 处 210→1047/oct（×5）、
     8000Hz 处 128.7→25.5/oct（÷5）；<500Hz 频带 583→2550、8k~16k 127→23。
     ⚠ 总频带 1280→3072（×2.4），谱矩阵列数 1286→3078，Excel 约 8~9MB。
     全链路仍按 K 自适应；回退：LOG_GAMMA 置 0 走回 skew 幂律，LOG_BINS 改 1280 回 v55。
     ★ v77：F_MAX 只是「缺省/回退」= 48k 录音的 Nyquist；上传素材由 _vpCfg 覆盖成各自 sr/2。
       48k 口径下 <500Hz 约 2545 带、8k 以上约 25 带（γ/K 不变，轴整体拉到 24k）。 */
  F_MIN: 80, F_MAX: 24000, LOG_BINS: 3072, LOG_GAMMA: 0.95,
  /* ★ v53 对数采样低频密化：u=(k/K)^skew，skew>1 → 低频点更多、高频点更疏。
     对数轴本来就低频密，但 FFT 线性 bin 只有 15.6Hz，80~200Hz 的多个对数带
     会重复落进同一个 bin，旧版取带内 max 就画成水平台阶（低频锯齿）。
     故同时改插值（见 logSpectrum），而不是单纯加点数。skew=1 退回原口径。 */
  LOG_SKEW: 1.35,
  ENV_MS: 20,              // RMS 包络 / 脉冲对齐窗
  CAL_MS: 3000,            // 「一二三」校准段
  MAX_MS: 10000,           // 一句最多 10 秒
  STEP_MS: 100,            // 时间轴游标 / 频谱帧步进
  DB_FLOOR: -60,
  /* ★ v52 采集源头降噪：audioMode='recording' 是「高保真录音场景，无特殊处理」，
     我们不需要 AEC（纯采集、不外放），并避免 NS/AGC 把气声起音推向平衡/硬起音、
     避免 AGC 抬静音段底噪、避免 NS 改写 AIRFLOW_PROXY 的噪底。
     audioMode 基础库 3.17.3+；低于此版本自动跳过，其余参数不变。 */
  audioMode: 'recording', audioModeMin: '3.17.3',
  /* ★ v60 砖墙 40Hz 低切开关（默认开）：分析与回听共用同一份 PCM。
     F_MIN=80Hz，40Hz 留整整一个倍频程余量；开/关为两套口径，Excel 记 brickwall_hz。 */
  vpHighPassDefault: true, brickHz: 40
}


/* ═══════════════════ v78 即时音高曲线 · 纯本地 DSP ═══════════════════
   ★ 不改判定内核、不进 judge()、不写 CSV/Excel、不联网、不引库。
     仅用 RecorderManager 的 PCM 帧回调（frameSize 4KB @48k/16bit ≈ 42.7ms），
     降采样到 16k 后跑 YIN，把 F0 轨迹以独立右轴叠在腰带图上。
   ★ 音频规格沿用 v77 的 _recOpts()：48k/16bit/PCM/audioMode=recording；
     降采样只用于 F0 显示，绝不回写录音与判定口径。
   ★ 单音浊音限定：有伴奏/复音/混响时 YIN 返回 null，画断点不编音高。 */
/* PITCH_CORE_BEGIN */
const PITCH_CFG = {
  srIn: 48000, sr: 16000, decim: 3,
  /* ★ v82：用户肉眼只看趋势与音准，1 秒 5 个点足够（62.5 点/秒不可辨）。
     内部检测仍保持 20Hz（每 50ms 一次 YIN），每 4 票汇总成 1 个输出点，
     既把 CPU 降 3 倍，又用中位投票抹平偶发辅音/拒判窗，曲线更连贯。 */
  win: 512, hop: 800,               // 16k 域：32ms 窗 / 50ms 步进 → 20 次检测/秒
  outEvery: 4,                      // 4 票汇总 → 200ms 一点 → ★ 5 个音高点/秒
  tauMin: 13, tauMax: 228,          // ≈ 1230Hz ~ 70Hz
  /* ★ v83 参照 MPM/McLeod + tuner-core：固定 0.15 阈值在带噪/弱唱/气声时
     整窗拒判，是「侦测不到」的主因。改用相对全局最优谷的自适应阈值。 */
  relK: 0.88, relBase: 0.12, relMax: 0.60,  // NSDF 0.88×max 的 CMND 等价
  minRms: 0.004, clarityMin: 0.55,  // 清晰度改用 NSDF 峰高(1−dmin)语义
  hpA: 0.9902,                     // 25Hz@16k 一阶连续高通，去低频轰鸣
  semiLo: 36, semiHi: 84,           // 右轴 C2 ~ C6
  /* ★ v81 gap 从 120ms 放宽到 260ms：卡顿补算时相邻点间隔可能短暂拉大，
     不应把「还在连续唱」硬判成断开；真超 260ms 的静音/切后台仍会断。 */
  /* ★ v82 输出点距 200ms：丢 1 个汇总点(400ms)不该硬断，静音段仍由 f0=0 主动断；
     真切后台跳窗口后间隔 >2s，420ms 仍会断。5Hz 下 3000 点 = 10 分钟。 */
  /* ★ v84 自检：真机抖动下相邻点间隔可达 500ms，420 会误断线。
     5Hz 点距 200ms，600ms 容忍 3 格；真静音仍由 f0=0 主动断，
     切后台 >2s 的间隔远超 600ms 也仍会断。 */
  maxPts: 3000, gapMs: 600,
  /* ★ v79 性能：YIN 移出帧回调，改由 10Hz 图表循环分批处理；
     每 tick 最多 8 个窗口，落后过多直接跳到最新（留断点不硬连）。 */
  /* ★ v80 关键修复：环形缓冲必须能容纳「两次 pump 之间」的全部样本。
     v79 的 ring 只有 1 个窗口(512)，而 pump 由 10Hz 循环驱动，
     期间 ringN 已推进约 1600 样本；落后窗口被覆盖 → 读到循环重复的脏数据，
     真人声（vibrato/辅音/共振峰移动）周期性被破坏 → YIN 大面积拒判。 */
  /* ★ v81：卡顿（蓝牙回调挤占 / 视图层渲染 / 切后台）时不允许曲线断掉。
     v80 的 ring 只够回看 1.06s，卡 1.5s 就触发「跳最新 + 写 f0=0 假断点」，
     实测留出 1952ms 时间空洞 → 用户看到「一卡线就中断」。 */
  ringExtraHops: 40,            // 512 + 40×800 = 32512 样本 ≈ 2.03s@16k（仅 130KB）
  /* ★ v83 架构解耦：DSP 独立 timer，不再挂在 10Hz 图表循环里和
     drawChart / syncYAxis / setData / previewMarks 串成一个长回调。
     参照实时调音器的「音频线程 → 后台 DSP → UI 轮询」三角色分离。 */
  pumpMs: 50,                     // 独立 20Hz DSP 时钟 = 内部检测节奏（hop 800@16k = 50ms）
  maxPerTick: 4,                  // 落后时最多追 4 窗；再落后就 coalesce 到最新，延迟不累积
  /* ★ v83 后置稳定层（行业通用：中值去孤立八度 + EMA + 大跳 snap） */
  medWin: 5, emaAlpha: 0.35, snapSemi: 5, snapNeed: 2,
  holdMs: 600,                    // 无有效票时保持上一可信音高（300ms 静音超时的放宽版）
  maxFill: 12,                    // coalesce 时最多补 12 个保持点（2.4s）
  /* ★ v79 绘制：只二分取窗内点 + 按像素列抽稀，杜绝每 tick 全量遍历 12000 点 */
  maxDrawPts: 400, minPxPerPt: 2,
  color: '#8054c7'
}
/* 48k→16k 抗混叠：31 抽头 Hamming-windowed sinc，截止 7k，再 3 取 1。
   直接取整数抽取会把 8k 以上混叠进基频带，YIN 会跟着假谷跑偏。 */
const PITCH_TAPS = (function () {
  const M = 31, fc = 7000 / 48000, t = new Float64Array(M), h = (M - 1) / 2
  let sum = 0
  for (let i = 0; i < M; i++) {
    const x = i - h
    const sc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x)
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (M - 1))
    t[i] = sc * w; sum += t[i]
  }
  for (let i = 0; i < M; i++) t[i] /= sum
  return t
})()
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
/* ★ v85 右轴音名网格（C2~C6，每 12 半音）一次算好。
   v84 每帧 5 次 Math.pow + pitchNote（含 Math.log）纯属重复计算。 */
const PITCH_GRID = (function () {
  const a = []
  for (let k = PITCH_CFG.semiLo; k <= PITCH_CFG.semiHi; k += 12) {
    const r = Math.round(k)
    a.push({ semi: k, name: PITCH_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1) })
  }
  return a
})()
/* ★ v85 绘图对象池（模块级单例，零每帧分配） */

/* ══════════════════ SG_BYPASS_BEGIN (v88 · 方案②) ══════════════════
   旁路 Savitzky-Golay 保形平滑 + 解析导数，只作佐证。
   依据：移动平均是「常数局部模型」，会压平波峰与肩部；SG 在滑动窗内
   拟合低阶多项式，保留峰高/峰宽/曲率，且同一核一次卷积即给出解析导数。
   窗口必须窄于要保留的特征（n 略小于最窄波峰 FWHM）：本链路单沿约
   100ms、160Hz 下 16 点，取 n=11（68.75ms）、p=3，留 5 点余量。
   ★ 边界：不进 analyze()/judge()、不改 CSV 18 列、不改帧协议与固件，
     不写进 _frames（判定链路看到的帧对象逐字段不变）。
   ★ 旁路口径：只读每帧的 t / kg，增量 O(n) 计算，不随总帧数变慢；
     对称核需要未来半窗，故平滑线比原始线滞后 (n−1)/2 × 6.25ms = 31ms，
     在实时反馈 200ms 预算内，界面如实标注。 */
const SG_CFG = { n: 11, p: 3, cap: PLOT_CAP, peakWin: 1600, lagMs: 31 }

/* 求 C = (XᵀX)⁻¹Xᵀ 的第 0/1/2 行（X 用居中样本坐标，避免病态）。
   第 0 行为平滑核；第 1 行 ×(1/dt) 为一阶导数 kg/s；第 2 行 ×2/dt² 为二阶。
   仅在模块加载时算一次（4×4 高斯-约当），运行时零矩阵运算。 */
function sgKernels(n, p) {
  const m = (n - 1) / 2, q = p + 1
  const X = []
  for (let i = 0; i < n; i++) {
    const r = new Float64Array(q), x = i - m
    for (let j = 0; j < q; j++) r[j] = j === 0 ? 1 : r[j - 1] * x
    X.push(r)
  }
  const A = []
  for (let a = 0; a < q; a++) { A.push(new Float64Array(q * 2)); A[a][q + a] = 1 }
  for (let a = 0; a < q; a++) for (let b = 0; b < q; b++) {
    let v = 0; for (let i = 0; i < n; i++) v += X[i][a] * X[i][b]
    A[a][b] = v
  }
  for (let k = 0; k < q; k++) {
    let piv = k
    for (let i = k + 1; i < q; i++) if (Math.abs(A[i][k]) > Math.abs(A[piv][k])) piv = i
    if (piv !== k) { const t = A[k]; A[k] = A[piv]; A[piv] = t }
    const d = A[k][k] || 1e-12
    for (let j = 0; j < q * 2; j++) A[k][j] /= d
    for (let i = 0; i < q; i++) if (i !== k) {
      const f = A[i][k]
      if (!f) continue
      for (let j = 0; j < q * 2; j++) A[i][j] -= f * A[k][j]
    }
  }
  const C = []
  for (let a = 0; a < q; a++) {
    C.push(new Float64Array(n))
    for (let j = 0; j < n; j++) {
      let v = 0; for (let b = 0; b < q; b++) v += A[a][q + b] * X[j][b]
      C[a][j] = v
    }
  }
  return { sm: C[0], d1: C[1], d2: C[2] }
}
const SG_K = sgKernels(SG_CFG.n, SG_CFG.p)

/* 全 TypedArray 环形缓冲，容量 = 60s 视窗；录制无上限也不会涨内存。 */
const SG_RING = {
  t: new Float64Array(SG_CFG.cap), sm: new Float32Array(SG_CFG.cap),
  d1: new Float32Array(SG_CFG.cap), d2: new Float32Array(SG_CFG.cap),
  raw: new Float64Array(SG_CFG.n), rw: 0, rn: 0, maSum: 0,
  w: 0, n: 0,
  /* 峰值保真对照：最近 peakWin 点的原始 / SG / 同宽移动平均 */
  pkK: new Float32Array(SG_CFG.peakWin), pkS: new Float32Array(SG_CFG.peakWin),
  pkM: new Float32Array(SG_CFG.peakWin), pw: 0, pn: 0
}
function sgReset() {
  const R = SG_RING
  R.w = 0; R.n = 0; R.rw = 0; R.rn = 0; R.maSum = 0; R.pw = 0; R.pn = 0
}
/* 每新帧调用一次：O(n) 卷积 + O(1) 滑动和，零分配。
   中心点 = 当前写入点往前半窗，邻域完整才算（边界不编数据）。 */
function sgPush(t, kg, dtMs) {
  const R = SG_RING, n = SG_CFG.n, half = (n - 1) / 2, K = SG_K
  R.raw[R.rw] = kg
  R.rw = (R.rw + 1) % n
  R.maSum += kg
  if (R.rn >= n) R.maSum -= R.raw[R.rw]     /* 被覆盖的旧点 */
  if (R.rn < n) R.rn++
  if (R.rn < n) return
  const c = (R.rw + half) % n                /* 中心在环中的物理位置 */
  const tc = t - half * dtMs
  let sm = 0, d1 = 0, d2 = 0
  for (let j = 0; j < n; j++) {
    const v = R.raw[(R.rw + j) % n]
    sm += K.sm[j] * v; d1 += K.d1[j] * v; d2 += K.d2[j] * v
  }
  const dt = dtMs > 0 ? dtMs / 1000 : 0.00625
  const w = R.w
  R.t[w] = tc; R.sm[w] = sm
  R.d1[w] = d1 / dt; R.d2[w] = 2 * d2 / (dt * dt)
  R.w = (w + 1) % SG_CFG.cap
  if (R.n < SG_CFG.cap) R.n++
  /* 对照样本：原始 / SG 平滑 / 同宽移动平均，1Hz 扫一次求峰值保真 */
  const q = R.pw
  R.pkK[q] = kg; R.pkS[q] = sm; R.pkM[q] = R.maSum / n
  R.pw = (q + 1) % SG_CFG.peakWin
  if (R.pn < SG_CFG.peakWin) R.pn++
}
/* 峰值保真：最近窗口内取 |raw| 最大时刻，比较 SG 与移动平均保住的幅度。
   移动平均压平波峰是已知缺陷，这个比值就是「保形」的直接可核对证据。 */
function sgFidelity() {
  const R = SG_RING, N = R.pn
  if (N < 20) return { raw: 0, sm: 0, ma: 0, keepSm: 0, keepMa: 0 }
  let bi = -1, bv = -1
  for (let i = 0; i < N; i++) {
    const a = Math.abs(R.pkK[i]); if (a > bv) { bv = a; bi = i }
  }
  if (bi < 0 || bv < 1e-6) return { raw: 0, sm: 0, ma: 0, keepSm: 0, keepMa: 0 }
  const raw = R.pkK[bi], sm = R.pkS[bi], ma = R.pkM[bi]
  return { raw: raw, sm: sm, ma: ma,
    keepSm: sm / raw * 100, keepMa: ma / raw * 100 }
}
/* 环内逻辑索引 → 物理索引；逻辑序列按时间升序 */
function sgPhys(k) { return (SG_RING.w - SG_RING.n + k + SG_CFG.cap * 2) % SG_CFG.cap }
function sgLower(t) {
  const R = SG_RING, N = R.n
  let lo = 0, hi = N
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (R.t[sgPhys(mid)] < t) lo = mid + 1; else hi = mid
  }
  return lo
}
/* SG_BYPASS_END (v88) */

const PLOT_POOL = {
  x: new Float32Array(PLOT_CAP), y: new Float32Array(PLOT_CAP),
  m: new Uint8Array(PLOT_CAP),              /* 0='' 1=pass 2=warn 3=bad */
  bx: new Float32Array(PLOT_CAP), bhi: new Float32Array(PLOT_CAP),
  blo: new Float32Array(PLOT_CAP), bm: new Uint8Array(PLOT_CAP),
  bv: new Uint8Array(PLOT_CAP), bk: new Int32Array(PLOT_CAP),
  res: { xs: null, ys: null, ms: null, n: 0, winPts: 0, drawn: 0,
          cols: 0, nCol: 0, budget: 0, envelope: false }
}
/* ★ v88 旁路平滑线独立池（不与 PLOT_POOL 抢缓冲） */
const SG_POOL = { x: new Float32Array(4096), y: new Float32Array(4096),
  seen: new Uint8Array(4096) }

const MARK_IDX = { '': 0, pass: 1, warn: 2, bad: 3 }
const MARK_KEY = ['', 'pass', 'warn', 'bad']
/* ★ v83 零分配：CMND 两个工作数组只建一次，pitchYin 每窗零 new。
   行业铁律：音频/DSP 路径不得高频 new Float64Array 触发 GC 卡顿。 */
const PITCH_SCRATCH = {
  d: new Float64Array(PITCH_CFG.tauMax + 1),
  cm: new Float64Array(PITCH_CFG.tauMax + 1)
}

function pitchDownChunk(i16, carry, tail) {
  /* ★ tail 保留上帧未被 3 整除的余样本，拼接后再抽取，保证相位严格连续。
     否则每 42.7ms 丢 2 个 48k 样本，YIN 跨帧窗口出现相位断层 → 周期性拒判。 */
  const M = PITCH_TAPS.length, half = (M - 1) >> 1
  const pre = tail && tail.length ? tail.length : 0, n = pre + i16.length
  const x = new Float32Array(n + M - 1)
  for (let k = 0; k < M - 1; k++) x[k] = carry[k] || 0
  for (let k = 0; k < pre; k++) x[M - 1 + k] = tail[k] / 32768
  for (let k = 0; k < i16.length; k++) x[M - 1 + pre + k] = i16[k] / 32768
  const outN = Math.floor(n / PITCH_CFG.decim), out = new Float32Array(outN)
  for (let j = 0; j < outN; j++) {
    const c = M - 1 + j * PITCH_CFG.decim
    let s = 0
    for (let t = 0; t < M; t++) {
      const q = c + t - half
      if (q >= 0 && q < x.length) s += PITCH_TAPS[t] * x[q]
    }
    out[j] = s
  }
  const rem = n % PITCH_CFG.decim
  /* carry 是下一帧开头之前的 M-1 个样本：必须排除留给下一帧的 rem 个 tail，
     否则 FIR 历史错位 rem 个样本，帧边界出现假瞬态。 */
  const nc = new Float32Array(M - 1)
  for (let k = 0; k < M - 1; k++) nc[k] = x[n - rem + k]
  const nt = new Int16Array(rem)
  for (let k = 0; k < rem; k++) nt[k] = Math.round(x[M - 1 + n - rem + k] * 32768)
  return { out: out, carry: nc, tail: nt }
}

/* YIN（de Cheveigné & Kawahara 2002）：差函数 → 累积均值归一 → 首个低于阈值的谷
   → 局部最小细化 → 抛物线插值。取「首个谷」而非全局最小，专治低八度错误。 */
/* ★ v83 YIN + MPM 式相对谷选择（de Cheveigné & Kawahara 2002 / McLeod 2005）
   原版「首个 cm<0.15 的谷」在带噪时全局找不到 → 整窗 null。
   改为先取全局最小 dmin，再以 relBase + relK×dmin 作阈值取首个谷：
   NSDF≈1−CMND，故等价于「首个超过 0.88×max(NSDF) 的 key maximum」，
   既提升弱信号检出，又因相对全局峰而非绝对门限，不易被噪声牵着跳八度。 */
function pitchYin(frame) {
  const C = PITCH_CFG, W = frame.length, half = W >> 1
  const d = PITCH_SCRATCH.d, cm = PITCH_SCRATCH.cm
  let e = 0
  for (let i = 0; i < W; i++) e += frame[i] * frame[i]
  const rms = Math.sqrt(e / W)
  if (!isFinite(rms) || rms < C.minRms) return null
  const TM = Math.min(C.tauMax, half - 1)
  for (let tau = 1; tau <= TM; tau++) {
    let s = 0
    for (let i = 0; i < half; i++) { const v = frame[i] - frame[i + tau]; s += v * v }
    d[tau] = s
  }
  cm[0] = 1
  let run = 0, dmin = 1
  for (let tau = 1; tau <= TM; tau++) {
    run += d[tau]
    cm[tau] = run > 1e-12 ? d[tau] * tau / run : 1
    if (tau >= C.tauMin && cm[tau] < dmin) dmin = cm[tau]
  }
  /* 自适应阈值：干净信号≈0.12（比原 0.15 略严），带噪信号可放宽到 0.35 */
  const thr = Math.min(C.relMax, C.relBase + C.relK * dmin)  // 上限 0.60 防极端放宽
  let best = -1
  for (let tau = C.tauMin; tau < TM; tau++) { if (cm[tau] < thr) { best = tau; break } }
  if (best < 0) return null
  while (best + 1 < TM && cm[best + 1] < cm[best]) best++
  const a = best > 0 ? cm[best - 1] : cm[best], b = cm[best], c = best + 1 <= TM ? cm[best + 1] : cm[best]
  const den = 2 * (2 * b - a - c)
  const sh = Math.abs(den) > 1e-12 ? (c - a) / den : 0
  const tau = best + Math.max(-0.5, Math.min(0.5, sh))
  const f0 = C.sr / tau
  if (!isFinite(f0) || f0 < C.sr / C.tauMax || f0 > C.sr / C.tauMin) return null
  /* ★ 清晰度 = NSDF 全局峰高(1−dmin)，而非「选定谷相对局部阈值」：
     后者会因谷恰落在阈值附近而恒≈0，把带噪但周期明确的有效窗误杀。
     clarityMin=0.55 即 dmin<0.45，实测高噪下诚实拒判且零错音。 */
  const clarity = 1 - dmin
  if (clarity < C.clarityMin) return null
  return { f0: f0, clarity: clarity, rms: rms }
}

function pitchSemi(f) { return 69 + 12 * Math.log(f / 440) / Math.LN2 }
function pitchNote(f) {
  const s = pitchSemi(f), r = Math.round(s)
  return { name: PITCH_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1),
    cents: Math.round((s - r) * 100), semi: s }
}
/* PITCH_CORE_END */

/* ══════════════════ PITCH_LABEL_BEGIN (v89) ══════════════════
   音名标注：在音高曲线上「跳了一个音」或「固定时间到」时，标出具体是哪个音。
   参考旋律转录 / tuner 的 note-event 思路：把连续半音轨迹量化成离散音符事件，
   用「音名变化」而非连续半音差做触发，颤音（±80¢）不会被误判成换音。
   ★ 严格旁路：纯函数只读 P.pts，不改点、不改 DSP 时钟、不进 judge /
     不改置信度、不写 CSV 与 Excel 元数据、不动固件与 BLE 协议。 */
const PITCH_LABEL_CFG = {
  jumpSemi: 1,        /* 量化音名差 ≥1 半音 = 跳了一个音 */
  confirmPts: 2,      /* 新音需连续 2 个输出点（400ms@5Hz）才确认，抗抖动 */
  everyMs: 3000,      /* 固定时间兜底：长音不跳也每 3 秒标一次 */
  minGapMs: 500,      /* 两次标注最小间隔，防跳音/定时同时触发连标 */
  minPx: 48,          /* 标签最小水平间距，防视觉重叠 */
  maxLabels: 240,
  showCents: false,   /* 默认只标音名；状态行已有 Hz 与音分 */
  boxH: 13
}
/* 全量增量扫描：一次遍历同时处理跳音与定时，O(n)。
   pts.splice 裁剪后首末 t 会变，调用方按「首末 t + 长度」做缓存键，绝无脏缓存。 */
function pitchLabelsOf(pts, opt) {
  const C = PITCH_LABEL_CFG, O = opt || {}
  const onJump = O.jump !== false, onTimed = O.timed !== false
  const everyMs = O.everyMs > 0 ? O.everyMs : C.everyMs
  const need = C.confirmPts
  const out = []
  if (!pts || !pts.length) return out
  /* ★ 抗颤音关键：不直接 Math.round(每点 semi)（±60¢ 颤音会跨音名），
     而对最近 need 点取均值再量化，并用「与上次标注音的半音差」做滞后判定。
     真实换音是持续偏移，颤音围绕基准摆动，均值仍落在原音名内。 */
  const win = new Float64Array(need)
  let wn = 0, lastT = -1e9, lastMidi = -999, jumpN = 0
  const emit = (p, midi, avg) => {
    const r = Math.round(midi)
    const name = PITCH_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1)
    const cents = Math.round((avg - r) * 100)
    out.push({ t: p.t, semi: avg, midi: r, name: name, cents: cents,
      text: name + (C.showCents ? (cents >= 0 ? '+' : '') + cents + '¢' : '') })
    lastT = p.t; lastMidi = midi; jumpN = 0
    if (out.length > C.maxLabels) out.shift()
  }
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]
    /* 断点 / 置信保持点不参与音符事件，避免把「保持」标成新音 */
    if (!p.f0 || p.held || !(p.semi > 0)) { wn = 0; jumpN = 0; continue }
    win[wn % need] = p.semi; wn++
    if (wn < need) continue
    let sum = 0
    for (let q = 0; q < need; q++) sum += win[q]
    const avg = sum / need
    const midi = Math.round(avg)
    if (p.t - lastT < C.minGapMs) continue
    /* 首个稳定音作为基准音标一次：跳音有参照、定时模式也有起点 */
    if (lastMidi === -999 && (onJump || onTimed)) { emit(p, midi, avg); continue }
    let did = false
    if (onJump && Math.abs(avg - lastMidi) >= C.jumpSemi) {
      jumpN++
      if (jumpN >= need) { emit(p, midi, avg); did = true }
    } else jumpN = 0
    if (!did && onTimed && p.t - lastT >= everyMs) emit(p, midi, avg)
  }
  return out
}
/* PITCH_LABEL_END (v89) */



/* ★ v44 按流派定义重制：四个唱法不再由「绝对区间」定义，而是三维度规则组合。
   起音（硬起音 / 软起音 / 舒起音）· 声带模式（厚 / 薄 / stiff）· 喉位（高 / 中性，仅倾向）。
   学术映射：HARD=glottal onset、ASPIRATE=breathy onset、BALANCED=simultaneous onset（舒起音）、
   THICK≈M1/TA 主导、THIN≈M2/CT 主导；混声在喉科学上不是第三机制。
   喉位只有 C 级音频代理，永不参与硬判定；强混/弱混只能输出「音色倾向（启发式估计）」。
   ★ 明确不是分类准确率、不是唱法对错判决；阈值需自行采标定。 */
/* ★ v87 歌手共振峰区（Sundberg 2.5–3.5kHz），供频谱画布参考带 */
const AP_SF = [2500, 3500]

const VOICE_TYPES = [
  { key: 'modal', label: '真声', desc: '硬起音 + 声带厚模式',
    rule: { onset: 'HARD', fold: 'THICK', larynx: null, level: '声区判断' } },
  { key: 'falsetto', label: '假声', desc: '软起音 + 薄模式（stiff/绷紧型）',
    /* ★ v63：声带轴回到厚/薄二值，stiff 降为显示标签与备注，不再作独立硬判据。
       端侧没有刚度专属谱代理，v46 用「薄谱形 + 相对个人 F0 bin 偏高」凑出的 STIFF
       本质是音区索引，与「基频不携带声区信息」（M1/M2 在 F3~F#4 重叠约一个八度）冲突。
       假声与弱混同属薄，靠起音（软起音 vs 舒起音）分开，正是流派定义里最稳的分界。 */
    rule: { onset: 'ASPIRATE', fold: 'THIN', larynx: null, level: '声区判断' } },
  { key: 'strongMix', label: '强混', desc: '舒起音 + 厚模式 + 高喉位',
    rule: { onset: 'BALANCED', fold: 'THICK', larynx: 'HIGH', level: '音色倾向（启发式估计）' } },
  { key: 'lightMix', label: '弱混', desc: '舒起音 + 薄模式 + 高喉位',
    rule: { onset: 'BALANCED', fold: 'THIN', larynx: 'HIGH', level: '音色倾向（启发式估计）' } }
]

/* 三维模型口径声明。没有一组绝对阈值——文献只给方向与量级，阈值全部「需自行采标定」。
   F0 已降级为 20Hz bin 索引，不参与判别（M1/M2 在 F3~F#4 重叠约一个八度）。 */
/* ═══════════════════════════════════════════════════════════════
   ★ v64 假声专项「双通道强佐证」：腰带腹压速率 × 音频漏气代理交叉
   用户口径：假声气用得多，肚子一定凹得比别的唱法明显（气球物理），
   受过训练的歌手只是「凹得没那么快」，所以判的是【相对速率】不是凹不凹。
   实施边界（与 v63 前的结论一致）：
     · 腰带测腹围位移，不是肺容积/气流量；跨人绝对斜率不可判
       → 用同人同句句内 z 分数，或个人基线双锚点，无绝对阈值
     · 音频侧 AIRFLOW_PROXY 是【声门漏气】，腰带斜率是【呼吸消耗速率】，
       物理量不同、不完全共线 → 真新证据（不像喉位那样重复计权）
     · 只作用于假声候选字（四类里只有假声定义自带高漏气）
     · 一致 → 升一档置信度；冲突 → 给「有支撑干预/塌陷来自支撑」提示，
       不降结论；绝不进 ok、不进 hit、不进句级投票、不改符合判定
     · 只有「内录 + 腰带已连接 + 3 秒脉冲校准通过」才有共同时间轴；
       上传音频与其他会话没有脉冲，诚实标「气息未联动」
   阈值全部需自行采标定；对齐门限 50ms（字最短 150ms，腰带批 120ms）。
   ═══════════════════════════════════════════════════════════════ */
const BELT_LINK = {
  level: 'B',
  role: '假声专项强佐证：一致时升一档置信度；不进 ok / 不进 hit / 不进句级投票',
  alignTolMs: 50,
  minPoints: 3,
  zThresh: 0.5,
  confStep: 1,
  anchorKey: 'beltSlope',
  def: '字窗内腰带 kg 的最小二乘下降速率 / 幅值基准 / 秒（与 slopeN 同口径），取句内或个人基线的 z 分数',
  note: '腰带测腹围位移不是气流量；只作同人同句相对量，绝无绝对阈值；需自行采标定'
}

/* ═══════════════════════════════════════════════════════════════
   ★ v65 四类个人基准（可选）：测之前先让本人用真声/假声/强混/弱混各说一次「一二三」，
   按【类】存该人的频段与特征锚点，之后判定时给该类一个「类内典型度」加成。
   设计红线：
     · 可选 —— 一类都没采时，句级排序与单字判定与 v64 逐字节同行为
     · 不改 ok 判定式（仍是 起音 && 声带模式），不改 zThin / O / Th / 置信度档位机
     · 不直接拿类基准替换 z 的句内参照：若用纯假声基准求 zThin，薄字 z≈0
       会被判成「厚薄重叠区」，那是把典型度误当成偏离度，方向就反了
     · 所以类基准走独立量「类内典型度」：该字特征相对【该类】分布的平均 |z|
       → 0~1，越像该人的这一类越接近 1，只作用于句级排序与主页面显示
     · 频段均值（3072 对数带 dB）随类存档，供日后核对/可视化，当前不进判定
   ═══════════════════════════════════════════════════════════════ */
const TYPE_BASE = {
  key: 'ksst_voice_baseline_bytype',
  minWords: 2,            /* 「一二三」= 3 字，留 1 字余量 */
  minAnchors: 2,          /* 某字段少于 2 个有效锚点则该字段不参与典型度 */
  zSpan: 3.0,             /* 平均 |z| 映射到典型度的跨度（需自行采标定） */
  /* ★ v66：基准采集是刻意「说标准的一二三」，标准度很高、容易做准，
     所以类内典型度不再是小修正，而是与规则匹配率平权：50% / 50%。
     仍只作句级排序，不改 ok / 不改置信度 / 弃权仍看匹配率。
     再往上会让基准压过规则票数，与「弃权看匹配率」形成矛盾，故停在 50%。 */
  /* ★ v67 可调滑条：0 = 完全按规则，1 = 只参考上传的基准，中间按百分比。
     voteWeight 只作默认值；实际每句读 TYPE_BASE.weightKey 的缓存值。 */
  voteWeight: 0.50,       /* 默认权重（滑条中点，需自行采标定） */
  weightKey: 'ksst_typebase_weight',
  weightStep: 5,          /* 滑条步进 5% */
  weightNote: '0=完全按规则，100=只按基准；滑动即时实时重算主页面结论，松手才重写 Excel',
  level: 'B',
  role: '仅句级排序加成 + 类内典型度显示；不进 ok / 不进 hit / 不调置信度档位',
  note: '按类采集、按类使用；缺某一类时该类自动退回原有句内口径，不惩罚也不伪造',
  def: '类内典型度 = 1 − 平均 |标准分| / 跨度，标准分相对该类基准的同类锚点分布求'
}
/* ★ v69 云端基准库：只存【分析后的基准数据】（四类锚点 + 频段均值），
   实测单类约 17KB / 四类约 67KB，远小于原始 wav 的 640KB(10s) 与 xlsx 的 9MB；
   用云数据库文档而非云存储文件，天然支持列表 / 选用 / 删除，省一次文件下载解析。
   需 mp 后台开通云开发并建集合 ksst_typebase（权限「仅创建者可读写」）。 */
const CLOUD_BASE = {
  coll: 'ksst_typebase',
  nameKey: 'ksst_cloud_active_name',
  maxList: 50,
  note: '云端只存分析后的基准数据（四类锚点+3072频段均值），不传原始音频/谱矩阵/xlsx',
  fallback: '云端未开通或网络不可用时，本地基准照常可用，不阻塞任何判定',
  /* ★ v71 云函数：列表/取回/保存/删除走 ksstTypeBase，服务端再做一次白名单与 _openid 隔离；
     云函数未部署时自动降级为客户端直连数据库（功能可用，但列表上限 20 条）。 */
  fn: 'ksstTypeBase',
  directLimit: 20,          /* 小程序端 collection.get() 默认/上限 20 条；云函数端 100 条 */
  /* ★ v70 定版：上传字段显式白名单，代码强制「四类锚点 + 频段均值」，
     不靠「当前 tb 里恰好没有别的字段」这种约定，防止日后混入 rows/pcm/fp。 */
  payloadFields: ['anchors', 'meanLog', 'words', 'at', 'durMs']
}
/* ★ v70 特征口径指纹：版本 + 判定实际消费的锚点键 + 频段数。
   旧云端存档若与当前口径不符，选用时提示重采（仍允许用，不阻塞）。 */
function typeBaseFingerprint() {
  return VOICE_MODEL.version + '|' +
    VOICE_MODEL.fold.features.concat(VOICE_MODEL.airflow.features)
      .concat(['f0', 'cpp', 'centroid']).join(',') + '|' +
    (AUDIO_CFG.LOG_BINS || 0)
}
/* 只组装允许上传的字段；anchors 内非有限值丢弃，meanLog 保留原精度（0.1dB 整数化在 meanLogOf 内） */
function cloudPayloadOf(tb) {
  const out = {}
  const src = (tb && tb.types) || {}
  VOICE_TYPES.forEach(v => {
    const t = src[v.key]
    if (!t) return
    const o = {}
    CLOUD_BASE.payloadFields.forEach(k => { if (t[k] != null) o[k] = t[k] })
    if (o.anchors && typeof o.anchors === 'object') {
      const a = {}
      Object.keys(o.anchors).forEach(k => {
        const arr = o.anchors[k]
        if (Array.isArray(arr)) a[k] = arr.filter(x => isFinite(x))
      })
      o.anchors = a
    }
    out[v.key] = o
  })
  return out
}
function loadTypeBaseline() {
  try {
    const b = wx.getStorageSync(TYPE_BASE.key)
    return (b && b.types && typeof b.types === 'object') ? b : null
  } catch (e) { return null }
}
/* ★ 类内典型度：相对【该类】的特征锚点分布求标准分，再取平均绝对标准分。
   feat 里没有的字段自动跳过；至少要有 1 个有效字段才返回数值，否则 null。 */
function typeAffinity(feat, vtKey, tb) {
  if (!tb || !tb.types || !tb.types[vtKey] || !feat) return null
  const an = tb.types[vtKey].anchors || {}
  const keys = VOICE_MODEL.fold.features.concat(VOICE_MODEL.airflow.features)
    .concat(['f0', 'cpp', 'centroid'])
  let sum = 0, n = 0
  keys.forEach(k => {
    const arr = an[k]
    if (!arr || arr.length < TYPE_BASE.minAnchors || !isFinite(feat[k])) return
    sum += Math.abs(zOf(feat[k], arr)); n++
  })
  if (!n) return null
  return clamp01(1 - (sum / n) / TYPE_BASE.zSpan)
}
/* ★ 类内频段均值：把本句谱矩阵每行（一个时刻）的对数带取逐带平均，
   四舍五入 0.1dB 存本地，供日后核对/可视化；当前不进判定。 */
function meanLogOf(fp) {
  if (!fp || !fp.rows || !fp.rows.length) return []
  /* rows 是紧凑字符串：6 个特征 | 3072 个 dB×10 整数（与 analyzeNotes 同解析口径） */
  const first = String(fp.rows[0]).split('|')
  const K = first.length > 6 ? first[6].split(',').length : 0
  if (!K) return []
  const out = new Array(K).fill(0)
  let c = 0
  for (let i = 0; i < fp.rows.length; i++) {
    const a = String(fp.rows[i]).split('|')
    if (a.length <= 6) continue
    const q = a[6].split(',')
    if (q.length !== K) continue
    for (let k = 0; k < K; k++) { const v = Number(q[k]); out[k] += isFinite(v) ? v : 0 }
    c++
  }
  if (!c) return []
  return out.map(v => Math.round(v / c) / 10)   /* dB×10 → dB，保留 0.1dB */
}

const VOICE_MODEL = {
  version: 'v44-3dim',
  onset: { maxMs: 300, minMs: 60, padCycles: 30,
    weights: { lead: 0.45, rise: 0.35, hnr: 0.20 },
    hard: 0.30, balanced: [0.42, 0.58], aspirate: 0.70, fuzzy: 0.12,
    /* ★ v54 起音轴严格三类，无第四种：硬起音 / 软起音 / 舒起音。
       BALANCED（simultaneous onset）按流派定义为「舒起音」。
       拒绝态是「这一音判不出来」，不是起音类型，显示层单独走「不可判定」+原因。 */
    values: ['HARD', 'ASPIRATE', 'BALANCED'],
    labels: { HARD: '硬起音', ASPIRATE: '软起音', BALANCED: '舒起音' },
    rejects: { ONSET_TRANSITION: '起音边界模糊', ONSET_CONSONANT_MASKED: '辅音起头不可判定', UNKNOWN: '未测' } },
  /* ★ v63 声带模式轴：厚 / 薄二值（stiff 只作薄模式的显示标签，不进判别）。
     基频彻底退出判别：只留 20Hz 分层索引与 175Hz 证据权重支点（后者不判类别，
     只按音高分配已有证据的可靠性）。F0 绝对音域不再给任何类别投票。 */
  fold: { binHz: 20, margin: 0.5, values: ['THICK', 'THIN'],
    features: ['h12', 'alpha', 'h1a3', 'gain24'],
    stiffLabel: 'stiff/绷紧型（薄模式的显示标签，非独立硬判据，需 EGG/气流标注集再恢复三值轴）' },
  larynx: { level: 'C', mode: 'TENDENCY_ONLY', zThresh: 1.0 },
  /* ★ v47 AIRFLOW_PROXY：Stiff 构型的高气流是「闭合不全/漏气」的佐证，
     不是纵向刚度的因果指纹——Zhang 2017/2019 单扫刚度得到 刚度↑→声门流幅度↓，
     Barone 2021 Estill 四条件实测则 Stiff 由高气流判别（Psg/气流/jitter 88.7%）。
     两者扫的不是同一个东西：构型把 Psg 与闭合一起变了，端侧只测得到漏气噪声。
     故该代理与薄谱形共线，只调置信度 + 出拒绝态，绝不进 ok 硬条件、不再计一次权。
     ★ 无绝对阈值：zThresh / gateMs / binHz 文献全部未给，需自行采标定。
     ★ 端侧无元音识别，「同元音比较」无法严格实现，只以 F0 bin 分层近似，不硬做。 */
  airflow: { level: 'B/C', role: '置信度调节 + 拒绝态，不进 ok 硬条件',
    features: ['airNoise', 'airCppV'], zThresh: 0.5,
    gateMs: [80, 150], binHz: 20, minFrames: 2,
    def: '逐帧噪底/HNR + 仅浊音帧 CPP 的个人内 z 分数（气流代理，非气流量测量）',
    reject: ['ONSET_AIR_CONTAMINATED', 'PROXY_ONLY'] },
  quality: { snrMin: 15, hnrMin: 0.30 },
  /* ★ v51 现行最有效、效率最高的「分配模式」：cascade + selective + speaker-norm。
     不新增任何 FFT / 库 / 云端，只把三样东西按信息量与可靠性重新分配：
       ① 算力：质量门级联早退 + 只在浊音/音级稳态帧/起音短窗上算（v42 已有）
       ② 证据：句级投票按每音证据权重分配，而非「一音一票等权」
       ③ 标注预算：句级证据强度/边界样本写进 Excel，日后按不确定性优先标注
     依据：selective classification 的 coverage–risk 权衡；VTLN/说话人内归一化；
     Iseli 2007 H1*-H2* 与 F0 在约 175Hz 变号、高 F0 改依赖 F1，H1*-A3* 对所有人依赖 F1/F2/F3。
     ★ 所有数值均标「需自行采标定」，文献未给端侧阈值。 */
  evidence: {
    mode: 'cascade-selective-speaker-norm',
    quality: { cppMin: 0.8 },              /* 二级质量门，CPP 近似已是已有特征，零新增计算 */
    foldF0PivotHz: 175, foldF0Span: 80,
    foldWeightsLow:  { h12: 1.0, alpha: 1.0, h1a3: 1.0, gain24: 1.0 },
    foldWeightsHigh: { h12: 0.4, alpha: 1.3, h1a3: 1.5, gain24: 0.8 },
    vote: { onsetPenalty: 0.60, airPenalty: 0.75, rejectPenalty: 0.40 },
    /* ★ v52 帧级 SNR 降权：文献里 SNR 掉到约 10dB 时噪声开始改 HNR，
       低 SNR 的音在句级投票里降权（不改判定阈值、不改 ok 判定式）。需自行采标定。 */
    snrMinDb: 10, snrPenalty: 0.75,
    abstainRate: 0.35, margin: 0.08       /* 覆盖–风险权衡：低于此或前二名过近 → 弃权 */
  },
  window: { steady: 0.60, onsetMaxMs: 300, guard: 'onset↔steady 之间弃用' },
  beltLink: BELT_LINK,
  typeBase: TYPE_BASE,
  reject: ['SIGNAL_QUALITY', 'TRANSITION', 'OVERLAP', 'NEED_CALIBRATION',
    'ONSET_TRANSITION', 'ONSET_CONSONANT_MASKED', 'LARYNX_UNKNOWN',
    'ONSET_AIR_CONTAMINATED', 'PROXY_ONLY']
}
/* 判定上下文：voiceTendency(feat, vt) 是历史调用签名，不能改；
   句内锚点、个人基线、坚硬口径由 _vpRecognize 填进这里供 judge 读取。 */
let VOICE_CTX = { notes: [], baseline: null, calibrated: false, belt: null, typeBase: null }


function hannWin(n) {
  const w = new Float32Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1))
  return w
}
const HANN = hannWin(AUDIO_CFG.FFT_N)
/* ★ v86 FFT 工作区复用：spectrumAt 每帧新建 re/im 两个 Float32Array(N)，
   101 帧 ≈ 1.6MB 短命分配。db/pw 不池化（被 frames 长期持有），只池化工作区。 */
const FFT_RE = new Float32Array(AUDIO_CFG.FFT_N)
const FFT_IM = new Float32Array(AUDIO_CFG.FFT_N)

/* 原地 radix-2 FFT（不引库、不上云） */
function fftRadix2(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0
      /* ★ v86 一次算下标、各值只读一次：运算顺序与 v85 完全相同 → 逐位等价。
         原来 re[ib]/im[ib] 各被读 4 次 TypedArray 索引，热路径上纯浪费。 */
      const half = len >> 1
      for (let k = 0; k < half; k++) {
        const ia = i + k, ib = ia + half
        const ur = re[ia], ui = im[ia], xr = re[ib], xi = im[ib]
        const vr = xr * cr - xi * ci
        const vi = xr * ci + xi * cr
        re[ia] = ur + vr; im[ia] = ui + vi
        re[ib] = ur - vr; im[ib] = ui - vi
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr
      }
    }
  }
}

/* pcm: Float32Array(-1..1)；center: 窗中心样本号。
   返回 { db: Float32Array(N/2) 归一化到该帧峰值 0dB, feat, rms } */
function spectrumAt(pcm, center, srArg) {
  /* ★ v77 sr 由调用方给（素材原生采样率）；缺省回退录音默认，保证 v34 链路不变 */
  const N = AUDIO_CFG.FFT_N, sr = srArg || AUDIO_CFG.sampleRate
  const re = FFT_RE, im = FFT_IM
  im.fill(0)                 /* 池复用：虚部必须每帧清零 */
  const st = center - (N >> 1)
  let sq = 0
  for (let i = 0; i < N; i++) {
    const v = (st + i >= 0 && st + i < pcm.length) ? pcm[st + i] : 0
    re[i] = v * HANN[i]
    sq += v * v
  }
  const rms = Math.sqrt(sq / N)
  fftRadix2(re, im)
  const h = N >> 1, db = new Float32Array(h), pw = new Float32Array(h)
  let mx = 1e-12
  for (let i = 0; i < h; i++) {
    pw[i] = re[i] * re[i] + im[i] * im[i]
    if (pw[i] > mx) mx = pw[i]
  }
  for (let i = 0; i < h; i++) db[i] = Math.max(AUDIO_CFG.DB_FLOOR, 10 * Math.log10(pw[i] / mx + 1e-12))
  return { db: db, pw: pw, rms: rms, feat: frameFeatures(db, pw, sr, N) }
}

/* 一帧的可解释声学量：H1−H2（闭合/气声）、谱倾斜（高频衰减）、基频、谐波清晰度 */
function frameFeatures(db, pw, sr, N) {
  const binHz = sr / N
  const at = f => Math.max(1, Math.min(db.length - 1, Math.round(f / binHz)))
  /* 基频粗估：80~1100Hz 内取功率最大 bin（谐波结构下通常落在 F0 或 H2，够作参考量） */
  let f0 = 0, best = 0
  for (let i = at(80); i <= at(1100); i++) if (pw[i] > best) { best = pw[i]; f0 = i * binHz }
  const h1 = at(Math.max(80, f0)), h2 = at(Math.max(160, f0 * 2))
  const h12 = db[h1] - db[h2]
  let lo = 0, hi = 0
  for (let i = at(100); i <= at(2000); i++) lo += pw[i]
  for (let i = at(2000); i <= at(8000); i++) hi += pw[i]
  const tilt = 10 * Math.log10((hi + 1e-12) / (lo + 1e-12))
  /* 谐波清晰度：F0 整数倍处能量占比 */
  let hsum = 0, all = 0
  for (let i = at(80); i <= at(8000); i++) all += pw[i]
  if (f0 > 0) for (let k = 1; k <= 12 && k * f0 <= 8000; k++) {
    const c = at(k * f0)
    for (let d = -1; d <= 1; d++) hsum += pw[Math.max(1, Math.min(pw.length - 1, c + d))] || 0
  }
  return { f0: f0, h12: h12, tilt: tilt, harm: all > 0 ? Math.min(1, hsum / all) : 0 }
}

/* ★ v56 频率轴分配：bandTable（voiceprint-local.js 同公式）与绘制 x 轴共用。
   LOG_GAMMA>0 → γ 型：每 octave 频带数 ∝ f^-γ，低频密、高频疏，两端可独立拉到 ×5/÷5；
   LOG_GAMMA=0 → 退回 v53~v55 的 u=(k/K)^skew 幂律（skew=1 即原等比对数）。 */
function logFreqAt(u, skew, fMax) {
  /* ★ v77 fMax = 该素材 Nyquist(sr/2)，缺省回退默认，保证旧调用兼容 */
  const lo = Math.log(AUDIO_CFG.F_MIN), hi = Math.log(fMax || AUDIO_CFG.F_MAX)
  const g = AUDIO_CFG.LOG_GAMMA
  if (g && g > 0) {
    const A = Math.exp(-g * lo), B = Math.exp(-g * hi)
    return Math.exp(-Math.log(Math.max(1e-12, A - u * (A - B))) / g)
  }
  return Math.exp(lo + (hi - lo) * Math.pow(u, skew || AUDIO_CFG.LOG_SKEW || 1))
}
function bandCenterHz(k, K, fMax) {
  const sk = AUDIO_CFG.LOG_SKEW || 1
  return Math.sqrt(logFreqAt(k / K, sk, fMax) * logFreqAt((k + 1) / K, sk, fMax))
}
/* ★ X 轴对数频率：80Hz~16kHz 上取 LOG_BINS 个点。
   行业标准：对数轴才看得清基频与共振峰/谐波结构。
   ★ 低频锯齿根因：FFT 线性 bin 15.6Hz，而 80Hz 附近一个对数带只有 1.7Hz，
     旧版「带内取 max」让连续十几个点重复同一个 bin 值 → 水平台阶/锯齿。
     本版：带宽 < binHz 时在 FFT dB 谱上按中心频率线性插值（连续过渡，台阶消失）；
     带宽 ≥ binHz 时仍取带内峰值（高频不漏窄谐波）。 */
/* ★ v86 频带轴预计算（本轮最大 CPU 收益）。
   logSpectrum 每帧对 K 个频带各调 2 次 logFreqAt（内含 Math.log/exp/pow），
   一句 101 帧 × 3072 带 ≈ 31 万次超越函数，而轴只依赖 (fMax, binHz, K, dbLen)，
   整句恒定。改为每句算一次、逐帧查表，输出逐位一致。
   bandCenterHz / VP.bandTable 未改（前者只在绘制时按可见列调用，后者每句一次）。 */
const BAND_AXIS = { key: '', K: 0, fc: null, a: null, b: null, narrow: null, binHz: 0 }
function bandAxisOf(sr, N, fMax, dbLen) {
  const K = AUDIO_CFG.LOG_BINS, sk = AUDIO_CFG.LOG_SKEW || 1
  const binHz = sr / N, fTop = fMax || sr / 2
  const key = fTop + '|' + binHz + '|' + K + '|' + sk + '|' + dbLen + '|' +
    AUDIO_CFG.LOG_GAMMA + '|' + AUDIO_CFG.F_MIN
  if (BAND_AXIS.key === key) return BAND_AXIS
  const fc = new Float64Array(K), a = new Int32Array(K), b = new Int32Array(K)
  const narrow = new Uint8Array(K)
  for (let k = 0; k < K; k++) {
    const f0 = logFreqAt(k / K, sk, fTop), f1 = logFreqAt((k + 1) / K, sk, fTop)
    fc[k] = Math.sqrt(f0 * f1)
    if (f1 - f0 < binHz * 1.02) {
      narrow[k] = 1
      a[k] = 0; b[k] = 0
    } else {
      a[k] = Math.max(1, Math.round(f0 / binHz))
      b[k] = Math.max(a[k], Math.min(dbLen - 1, Math.round(f1 / binHz)))
    }
  }
  BAND_AXIS.key = key; BAND_AXIS.K = K; BAND_AXIS.fc = fc
  BAND_AXIS.a = a; BAND_AXIS.b = b; BAND_AXIS.narrow = narrow
  BAND_AXIS.binHz = binHz
  return BAND_AXIS
}
function logSpectrum(db, sr, N, fMax) {
  /* ★ v77 频率轴上限 = 素材 Nyquist（缺省 sr/2），binHz = sr/N 也随素材变；
     γ/K/F_MIN/FFT_N 不变，所以不同采样率的表按 fMax_Hz / fft_bin_hz 分组，不能混算。 */
  const K = AUDIO_CFG.LOG_BINS, flr = AUDIO_CFG.DB_FLOOR
  const A = bandAxisOf(sr, N, fMax || sr / 2, db.length)
  const out = new Float32Array(K)
  const fc = A.fc, na = A.narrow, aa = A.a, bb = A.b, binHz = A.binHz
  for (let k = 0; k < K; k++) {
    if (na[k]) {
      /* 低频：插值，不再重复同一 bin */
      const x = fc[k] / binHz, i = Math.floor(x), t = x - i
      const v0 = (i >= 0 && i < db.length) ? db[i] : flr
      const v1 = (i + 1 >= 0 && i + 1 < db.length) ? db[i + 1] : flr
      out[k] = Math.max(flr, v0 * (1 - t) + v1 * t)
    } else {
      /* 高频：带内多 bin，取峰值 */
      let m = flr
      for (let i = aa[k]; i <= bb[k]; i++) if (db[i] > m) m = db[i]
      out[k] = m
    }
  }
  return out
}
/* ★ v53 画布文字截断：按字符估算宽度（中文约 1em、西文约 0.56em），
   不依赖 measureText（小程序 canvas 2d 各端实现不一）。用于杜绝图内文字溢出互叠。 */
function clipCanvasText(ctx, str, maxW) {
  const m = /(\d+(?:\.\d+)?)px/.exec(ctx.font || ''), fs = m ? Number(m[1]) : 10
  let w = 0, out = ''
  const src = String(str == null ? '' : str)
  for (let i = 0; i < src.length; i++) {
    const cw = src.charCodeAt(i) > 255 ? fs : fs * 0.56
    if (w + cw > maxW) return out + '…'
    w += cw; out += src[i]
  }
  return out
}

/* ★ v44 从已算好的对数频带离线重算新特征，不重跑 FFT、不改 Excel 列结构。
   口径声明（对齐文献，避免「私有第四口径」）：
   alpha   = 50–1000Hz 平均 dB − 1–5000Hz 平均 dB   （GeMAPS α ratio 的 dB 差形式）
   h1a3    = 80–300Hz 平均 dB − 2.5–3.5kHz 平均 dB （H1−A3 的带代理，非精确共振峰）
   gain24  = 2–4kHz 平均 dB − 0.5–2kHz 平均 dB    （2–4kHz 相对增益）
   centroid= 线性功率加权的谱质心 Hz               （喉位/元音空间代理，C 级）
   cpp     = 谱峰相对 24 点平滑谱的最大突出 dB     （CPP 近似，仅质量门辅助）
   全部是「相对量 / 差分」，无一为绝对力值或绝对音域。 */
function bandFeatures(q, bt) {
  const n = Math.min(q.length, bt.length)
  const db = new Float32Array(n)
  for (let k = 0; k < n; k++) db[k] = Number(q[k]) / 10
  const meanB = (lo, hi) => {
    let a = 0, c = 0
    for (let k = 0; k < n; k++) if (bt[k].center >= lo && bt[k].center <= hi) { a += db[k]; c++ }
    return c ? a / c : AUDIO_CFG.DB_FLOOR
  }
  const alpha = meanB(50, 1000) - meanB(1000, 5000)
  const h1a3 = meanB(80, 300) - meanB(2500, 3500)
  const gain24 = meanB(2000, 4000) - meanB(500, 2000)
  let wp = 0, wf = 0
  for (let k = 0; k < n; k++) { const p = Math.pow(10, db[k] / 10); wp += p; wf += p * bt[k].center }
  const centroid = wp > 0 ? wf / wp : 1000
  let cpp = 0
  for (let k = 0; k < n; k++) {
    let a = 0, c = 0
    for (let d = -12; d <= 12; d++) { const j = k + d; if (j >= 0 && j < n) { a += db[j]; c++ } }
    const v = db[k] - (c ? a / c : AUDIO_CFG.DB_FLOOR)
    if (v > cpp) cpp = v
  }
  return { alpha: alpha, h1a3: h1a3, gain24: gain24, centroid: centroid, cpp: cpp }
}
/* ★ v47 气流代理之一：高频噪底相对低频谐波的 dB 差（漏气/湍流噪声代理）。
   6–16kHz 人声谐波已衰减，主要承载噪声；q 为 dB×10 整数，只用于个人内 z 分数，
   无 kg/dB 绝对阈值。不是气流量测量，会被 AGC/降噪/麦克风距离系统性改写。 */
function noiseFloorOf(q, bt) {
  const db = q.map(Number)
  const meanB = (lo, hi) => {
    let a = 0, c = 0
    for (let k = 0; k < bt.length; k++) {
      if (bt[k].center >= lo && bt[k].center < hi) { a += (db[k] || 0); c++ }
    }
    return c ? a / c : 0
  }
  /* ★ v77 高频带上限 = 本句频带表的末端（素材 Nyquist），不写死任何全局值 */
  const fTop = bt.length ? bt[bt.length - 1].hi : AUDIO_CFG.F_MAX
  return meanB(6000, fTop) - meanB(80, 1000)
}
function zOf(v, arr) {
  if (!arr || arr.length < 2) return 0
  let m = 0; arr.forEach(x => { m += x }); m /= arr.length
  let s = 0; arr.forEach(x => { s += (x - m) * (x - m) }); s = Math.sqrt(s / arr.length)
  return s > 1e-9 ? (v - m) / s : 0
}
function clamp01(v) { return Math.max(0, Math.min(1, v)) }
/* ★ v47 AIRFLOW_PROXY：同 F0 bin、个人基线优先的漏气代理 z 分数。
   airNoise↑（高频噪底相对升高）+ airCppV↓（周期性减弱）→ zAir↑＝漏气↑。
   与薄谱形共线，故只由 judge 用来调置信度与出拒绝态，不参与 ok 判定。 */
function airflowProxyOf(feat, notes, bl) {
  const M = VOICE_MODEL.airflow
  const arrOf = k => notes.map(n => n.feat && n.feat[k]).filter(v => isFinite(v))
  const gate = k => {
    const mine = feat[k]
    if (!isFinite(mine)) return { z: 0, n: 0, calibrated: false }
    const blArr = bl && bl.anchors && bl.anchors[k]
    const base = (blArr && blArr.length > 1) ? blArr : arrOf(k)
    /* 同 F0 bin 近似「同元音/同音高」分层：bin 内锚点够 3 个才用，
       否则退回个人基线或整句句内锚点（并降置信）。端侧无元音识别，不硬做。 */
    const inBin = []
    notes.forEach(n => {
      const f0 = n.feat && n.feat.f0, v = n.feat && n.feat[k]
      if (isFinite(f0) && isFinite(v) && Math.abs(f0 - (feat.f0 || 0)) <= M.binHz) inBin.push(v)
    })
    const use = inBin.length >= 3 ? inBin : base
    return { z: zOf(mine, use), n: use.length, calibrated: !!(blArr && blArr.length > 1) }
  }
  const a = gate('airNoise'), c = gate('airCppV')
  return { available: a.n >= M.minFrames && c.n >= M.minFrames,
    z: (a.z - c.z) / 2, zNoise: a.z, zCpp: c.z, n: Math.min(a.n, c.n),
    calibrated: a.calibrated && c.calibrated, gated: feat.airGated !== false,
    level: M.level, def: M.def }
}

/* ★ v44 起音层：从首超噪底帧起，按周期数延展（软起音可达 30+ 周期），上限 300ms。
   与稳态窗之间留护栏带，两层绝不互相污染；起音层用独立基线，不复用稳态 H1−H2/CPP。 */
function extractOnsetWindow(env, t0Ms, steadyT0Ms, envMs, f0, firstHarm) {
  /* ★ 起音瞬态是 0–150ms 尺度，100ms 谱帧解析不了，必须走 20ms 细包络。 */
  const cycMs = f0 > 0 ? 1000 / f0 : 5
  const winMs = Math.max(VOICE_MODEL.onset.minMs,
    Math.min(VOICE_MODEL.onset.maxMs, VOICE_MODEL.onset.padCycles * cycMs))
  const a = Math.max(0, Math.floor(t0Ms / envMs))
  /* ★ v61 护栏带起点：短字 20% 护栏为空时，至少保留 winMs 给起音层，
     否则 0–150ms 起音窗恒为空、全部字起音不可判定。 */
  const hardEnd = Math.max(Math.floor(steadyT0Ms / envMs),
    a + Math.max(2, Math.ceil(winMs / envMs)))
  const end = Math.min(a + Math.max(2, Math.ceil(winMs / envMs)), hardEnd)
  const w = end > a ? env.slice(a, end) : new Float32Array(0)
  if (w.length < 2) return { valid: false, consonant: false, riseMs: 0, lead: 0,
    hnrSlope: 0, hnrNorm: 0, f0Jitter: 0, cycles: 0, winMs: winMs, cycMs: cycMs }
  let mx = 1e-9
  for (let k = 0; k < w.length; k++) if (w[k] > mx) mx = w[k]
  const at = p => { for (let i = 0; i < w.length; i++) if (w[i] >= mx * p) return i * envMs; return w.length * envMs }
  const riseMs = Math.max(0, at(0.9) - at(0.1))
  /* 噪声→周期时延的纯音频代理：包络爬到峰值 50% 的时延 */
  const lead = clamp01(at(0.5) / Math.max(1, winMs)) * winMs * 0.5
  const hnrNorm = clamp01(riseMs / Math.max(1, winMs))
  const consonant = w[0] > mx * 0.6 && (firstHarm || 1) < 0.3
  return { valid: true, consonant: consonant, riseMs: riseMs, lead: lead,
    hnrSlope: -hnrNorm / 4000, hnrNorm: hnrNorm, f0Jitter: 0,
    cycles: cycMs > 0 ? riseMs / cycMs : 0, winMs: winMs, cycMs: cycMs }
}

/* ★ v44 三维度并行判定：质量门 →（起音 ∥ 厚薄 ∥ 喉位）→ 组装 + 置信度/拒绝态。
   输出保持 voiceTendency 的 {ok,hit,dev,why} 结构，额外给 dims / reason / confidence。 */
/* ★ v51 特征权重按 F0 分配：低 F0 维持原等权；高 F0 降低 H1−H2 权重（其在此区
   改依赖 F1、与元音耦合），提高 H1−A3/α 权重。平滑过渡，归一化后与原等权同尺度。
   只改「如何分配已有证据」，不加新特征、不加绝对阈值、不改 ok 判定式。 */
function foldWeights(f0) {
  const E = VOICE_MODEL.evidence
  const t = clamp01((f0 - (E.foldF0PivotHz - E.foldF0Span / 2)) / E.foldF0Span)
  const w = {}
  Object.keys(E.foldWeightsLow).forEach(k => {
    w[k] = E.foldWeightsLow[k] * (1 - t) + E.foldWeightsHigh[k] * t
  })
  return w
}
/* ★ v51 每音证据权重：只按信号可靠性分配，与唱法类别无关 → 一次算完四类共用。
   全部读已挂在 feat 上的量（onset.valid / airGated / harm），零新增 FFT、零重算谱。 */
function noteWeight(n) {
  const V = VOICE_MODEL.evidence.vote, E = VOICE_MODEL.evidence
  let w = 1
  const ow = n.feat.onset
  if (!ow || !ow.valid || ow.consonant) w *= V.onsetPenalty
  if (n.feat.airGated === false) w *= V.airPenalty
  if (!(n.feat.harm >= VOICE_MODEL.quality.hnrMin)) w *= V.rejectPenalty
  /* ★ v52 帧级 SNR 降权：只调句级投票权重，不改 judge() 的 ok 与任何阈值 */
  if (isFinite(n.feat.snrDb) && n.feat.snrDb < E.snrMinDb) w *= E.snrPenalty
  return w
}

/* ★ v64 腰带时间轴二分定位（_frames.t 单调，丢批留空洞仍单调） */
function beltIdxAt(frames, t) {
  let lo = 0, hi = frames.length - 1, best = -1, bd = Infinity
  while (lo <= hi) {
    const m = (lo + hi) >> 1, d = Math.abs((frames[m].t || 0) - t)
    if (d < bd) { bd = d; best = m }
    if ((frames[m].t || 0) < t) lo = m + 1; else hi = m - 1
  }
  return { idx: best, dist: bd }
}
/* ★ v64 字窗腹压归一化下降速率：与腰带内核 slopeN 同口径，正值＝凹得快。
   最小二乘斜率不受 tare 常数偏移影响；ref 用 ampRef，未定标时退回整句幅值/2。 */
function beltSlopeOf(frames, i0, i1, ref) {
  const a = Math.max(0, i0), b = Math.min(frames.length - 1, i1)
  if (b - a + 1 < BELT_LINK.minPoints) return NaN
  let n = 0, sx = 0, sy = 0, sxy = 0, sxx = 0, mx = -Infinity, mn = Infinity
  for (let i = a; i <= b; i++) {
    const x = frames[i].t || 0, y = frames[i].kg || 0
    n++; sx += x; sy += y; sxy += x * y; sxx += x * x
    if (y > mx) mx = y; if (y < mn) mn = y
  }
  const den = n * sxx - sx * sx
  if (!(den > 0) || n < 3) return NaN
  const slopeKgPerMs = (n * sxy - sx * sy) / den
  let r = ref > 0 ? ref : Math.max((mx - mn) / 2, 1e-6)
  const v = -slopeKgPerMs * 1000 / Math.max(r, 1e-6)
  return isFinite(v) ? v : NaN
}
/* ★ v64 逐字把音频字窗映射到腰带帧 → 句内/个人基线 z 分数 */
function beltLinkOf(notes, frames, tBase, lagMs, ampRef, baseline) {
  const empty = { linked: false, lagMs: null, alignedCount: 0, zRef: '', byIdx: {}, reason: '气息未联动' }
  /* ★ isFinite(null) 在 JS 里是 true，必须显式挡 null，否则上传路径会拿上一句的 lag 误联动 */
  if (!notes || !notes.length || !frames || frames.length < 20 ||
      lagMs == null || !isFinite(lagMs)) return empty
  const byIdx = {}, slopes = []
  notes.forEach(n => {
    const bt0 = tBase + n.t0 + lagMs, bt1 = tBase + n.t1 + lagMs
    const q0 = beltIdxAt(frames, bt0), q1 = beltIdxAt(frames, bt1)
    const aligned = q0.idx >= 0 && q1.idx >= 0 &&
      q0.dist <= BELT_LINK.alignTolMs && q1.dist <= BELT_LINK.alignTolMs
    const slope = aligned ? beltSlopeOf(frames, q0.idx, q1.idx, ampRef) : NaN
    byIdx[n.idx] = { aligned: aligned, slope: slope, dist: Math.max(q0.dist, q1.dist) }
    if (aligned && isFinite(slope)) slopes.push(slope)
  })
  if (slopes.length < 2) return Object.assign({}, empty, { byIdx: byIdx,
    reason: '气息联动样本不足（对齐字 < 2）' })
  const blArr = (baseline && baseline.anchors && baseline.anchors[BELT_LINK.anchorKey] &&
    baseline.anchors[BELT_LINK.anchorKey].length > 1) ? baseline.anchors[BELT_LINK.anchorKey] : null
  const arr = blArr || slopes
  Object.keys(byIdx).forEach(k => {
    const b = byIdx[k]
    b.z = isFinite(b.slope) ? zOf(b.slope, arr) : NaN
  })
  let alignedCount = 0
  Object.keys(byIdx).forEach(k => { if (isFinite(byIdx[k].z)) alignedCount++ })
  return { linked: true, lagMs: lagMs, alignedCount: alignedCount,
    zRef: blArr ? '个人基线双锚点' : '同句句内分布', byIdx: byIdx,
    slopes: slopes, reason: '' }
}
function confUp(c, step) {
  if (step <= 0) return c
  return c === 'low' ? (step > 1 ? 'high' : 'mid') : (c === 'mid' ? 'high' : 'high')
}

function judge(feat, vt) {
  const bad = (reason, why) => ({ ok: false, hit: 0, dev: [], why: why,
    reason: reason, confidence: 'low',
    /* ★ v64 早退也返回同构 belt，调用方无需额外判空 */
    belt: { z: null, slope: null, aligned: false, cross: 'none', note: '' },
    dims: { onset: 'UNKNOWN', thick: 'UNKNOWN', larynx: 'UNKNOWN', zF0: 0, airZ: 0, beltZ: 0 } })
  if (!feat || !vt || !vt.rule) return bad('SIGNAL_QUALITY', '无有效频谱')
  const M = VOICE_MODEL, notes = VOICE_CTX.notes || []
  /* ---- 1 质量门（纯相对量） ---- */
  if (!(feat.harm >= M.quality.hnrMin)) return bad('SIGNAL_QUALITY', '信号质量不足：谐波度过低')
  /* ★ v51 质量门级联早退：harm 勉强通过时再看已有 CPP 近似，极低则早退，
     避免把噪声帧送进后续所有层（算力按信息量分配）。CPP 只作门，不进判别。 */
  if (feat.cpp !== undefined && isFinite(feat.cpp) && feat.cpp < M.evidence.quality.cppMin &&
      feat.harm < M.quality.hnrMin * 1.5)
    return bad('SIGNAL_QUALITY', '信号质量不足：周期性过弱（CPP 近似）')
  /* ---- 2 起音层（独立基线，不复用稳态） ---- */
  const ow = feat.onset
  let O = 'UNKNOWN', oIdx = null, oWhy = ''
  if (!ow || !ow.valid) O = feat.onset && feat.onset.consonant ? 'ONSET_CONSONANT_MASKED' : 'UNKNOWN'
  else if (ow.consonant) O = 'ONSET_CONSONANT_MASKED'
  else {
    const lead = clamp01(ow.lead / Math.max(1, ow.winMs * 0.35))
    const rise = clamp01(ow.riseMs / Math.max(1, ow.winMs * 0.60))
    const hnr = ow.hnrNorm !== undefined ? clamp01(ow.hnrNorm) : clamp01(-ow.hnrSlope * 4000)
    oIdx = clamp01(M.onset.weights.lead * lead + M.onset.weights.rise * rise + M.onset.weights.hnr * hnr)
    if (oIdx < M.onset.hard) O = 'HARD'
    else if (oIdx > M.onset.aspirate) O = 'ASPIRATE'
    else if (oIdx >= M.onset.balanced[0] && oIdx <= M.onset.balanced[1]) O = 'BALANCED'
    else O = 'ONSET_TRANSITION'
    oWhy = '起音指数 ' + oIdx.toFixed(2) + '（上升 ' + ow.riseMs.toFixed(0) + 'ms / ' +
      ow.cycles.toFixed(0) + ' 周期 · 噪声先于周期 ' + ow.lead.toFixed(0) + 'ms）'
  }
  /* ---- 3 声带模式层：THICK / THIN 二值，同 F0 分层内相对比较 ----
     ★ v63：删除 zF0>0.5 把 THIN 升级成 STIFF 的分支。体-覆盖模型里纵向刚度
     主要控 F0 与声门流幅度，对 CQ/垂直相位差/输出谱形影响很小，端侧没有刚度
     专属谱代理；v46 那个相对音高索引会把「这句里偏高的字」误送进假声，
     与用户定义的「真声/假声都服务中低音区、音区会打架」直接冲突。
     zF0 仍算出并写进 dims/诊断文字，但只作分层索引与显示，绝不进 ok / Th / 投票。 */
  const pick = k => notes.map(n => n.feat[k]).filter(v => isFinite(v))
  const z = k => zOf(feat[k] || 0, pick(k))
  const bl = VOICE_CTX.baseline
  const f0Arr = (bl && bl.anchors && bl.anchors.f0 && bl.anchors.f0.length > 1)
    ? bl.anchors.f0 : pick('f0')
  const zF0 = zOf(feat.f0 || 0, f0Arr)   /* ★ v63 仅索引/显示，不参与判别 */
  /* ★ v51 证据按 F0 条件分配权重（等权是低 F0 的特例） */
  const fw = foldWeights(feat.f0 || 0)
  const fwSum = fw.h12 + fw.alpha + fw.h1a3 + fw.gain24
  const zThin = (fw.h12 * z('h12') + fw.alpha * z('alpha') + fw.h1a3 * z('h1a3')
    - fw.gain24 * z('gain24')) / fwSum
  let Th = 'OVERLAP'
  if (zThin < -M.fold.margin) Th = 'THICK'
  else if (zThin > M.fold.margin) Th = 'THIN'
  /* ---- 4 喉位层：C 级，仅倾向，永不参与硬判定 ---- */
  let Ly = 'UNKNOWN'
  if (isFinite(feat.centroid) && isFinite(feat.gain24)) {
    const zl = (z('centroid') + z('gain24')) / 2
    /* 无个人基线时只有句内相对参照（整句都高喉位会被摊平），放宽阈值并降置信 */
    const lz = M.larynx.zThresh * (VOICE_CTX.calibrated ? 1 : 0.6)
    Ly = zl > lz ? 'HIGH' : (zl < -lz ? 'LOW' : 'NEUTRAL')
  }
  /* ---- 5 组装 ---- */
  /* ★ v54 ON 只含三类；拒绝态由 onsetRejectText 单独表达，不当作第四种起音 */
  const r = vt.rule, dev = [], ON = M.onset.labels
  const onsetRejectText = M.onset.rejects[O] || ''
  const TK = { THICK: '厚模式', THIN: '薄模式', STIFF: 'stiff 模式（绷紧）',
    OVERLAP: '厚薄重叠区', UNKNOWN: '未测' }
  const LY = { HIGH: '偏高', NEUTRAL: '中性', LOW: '偏低', UNKNOWN: '未测' }
  let hit = 0
  if (O === r.onset) hit++
  else dev.push({ key: O.indexOf('ONSET') === 0 || O === 'UNKNOWN' ? 'ONSET_NOISE' :
      (r.onset === 'HARD' ? 'ONSET_LOWTRANS' : 'ONSET_NOISE'),
    name: '起音', val: oIdx == null ? 0 : oIdx, ref: [0, 1], unit: '',
    text: '起音 ' + (ON[O] || ('不可判定' + (onsetRejectText ? '·' + onsetRejectText : ''))) +
      '（应为 ' + (ON[r.onset] || r.onset) + '）' + (oWhy ? '；' + oWhy : '') })
  if (Th === r.fold) hit++
  else dev.push({ key: 'SOURCE_THICK', name: '声带模式', val: zThin, ref: [-1, 1], unit: 'z',
    text: '声带 ' + (TK[Th] || Th) + '（应为 ' + (TK[r.fold] || r.fold) + '，薄向 z=' +
      zThin.toFixed(2) + ' · 相对 F0 z=' + zF0.toFixed(2) + '）' })
  if (r.larynx && Ly !== r.larynx) dev.push({ key: 'RING_2_4K', name: '共鸣构型', val: 0, ref: [0, 0], unit: '',
    text: '共鸣构型' + LY[Ly] + '（与喉位相关但不可归因，仅供参考，不作硬判据）' })
  if (Ly === 'UNKNOWN') dev.push({ key: 'VOWEL_SPACE', name: '元音空间', val: 0, ref: [0, 0], unit: '',
    text: '元音空间代理不足，喉位未测' })
  const ok = O === r.onset && Th === r.fold
  let reason = null
  if (Th === 'OVERLAP') reason = 'OVERLAP'
  else if (O === 'ONSET_TRANSITION') reason = 'ONSET_TRANSITION'
  else if (O === 'ONSET_CONSONANT_MASKED') reason = 'ONSET_CONSONANT_MASKED'
  else if (Ly === 'UNKNOWN') reason = 'LARYNX_UNKNOWN'
  else if (!VOICE_CTX.calibrated) reason = 'NEED_CALIBRATION'
  /* ---- 6 气流代理（B/C 级）：只调置信 + 出拒绝态，绝不进 ok ----
     ★ v47：Stiff 构型高气流是漏气佐证，与薄谱形共线；不再计一次权、不改 ok。 */
  const air = airflowProxyOf(feat, notes, VOICE_CTX.baseline)
  if (!air.gated) reason = reason || 'ONSET_AIR_CONTAMINATED'
  else if (air.available && VOICE_CTX.calibrated && !air.calibrated && !reason) reason = 'PROXY_ONLY'
  const level = vt.level || '音色倾向（启发式估计）'
  const dims = { onset: O, thick: Th, larynx: Ly, onsetIndex: oIdx,
    zThin: zThin, zF0: zF0, airZ: air.available ? air.z : 0,
    /* ★ v54 拒绝态只是原因，不是起音类型 */
    onsetLabel: ON[O] || '', onsetReject: onsetRejectText }
  const head = '起音 ' + (ON[O] || ('不可判定' + (onsetRejectText ? '·' + onsetRejectText : ''))) + ' · 声带 ' + TK[Th] +
    ' · 喉位代理 ' + LY[Ly] + '（仅倾向）'
  const airNote = air.available
    ? '｜气流代理 z=' + air.z.toFixed(2) + '（B/C级,非气流量测量,仅调置信不硬判）'
    : '｜气流代理不可用（起音污染或帧不足）'
  const why = (ok ? (head + '｜符合 ' + vt.label + ' 规则（' + level + '）')
    : (head + '｜偏离 ' + vt.label + '：' + dev.map(d => d.text).join('、'))) + airNote
  /* 气流代理只调置信：stiff 规则下佐证相反把 high 降 mid；句内代理佐证强把 low 升 mid。
     与硬判定 ok 完全解耦，理由态一律保持 low。 */
  let conf = (VOICE_CTX.calibrated && !reason) ? 'high' : 'low'
  /* ★ v63：气流代理是假声类专项佐证（v46 起挂在 STIFF 规则上，随 fold2 改挂 key） */
  if (vt.key === 'falsetto' && air.available && !reason) {
    if (conf === 'high' && air.z < -M.airflow.zThresh) conf = 'mid'
    else if (conf === 'low' && air.z > M.airflow.zThresh) conf = 'mid'
  }
  /* ---- 7 v64 假声专项双通道交叉（强佐证，只调置信与提示） ----
     软拒绝态 NEED_CALIBRATION 仍允许升一档（有额外证据但未定标）；
     硬拒绝态（信号质量/重叠/起音边界/起音污染/喉位未测/仅代理可用）一律不升。 */
  const BL = M.beltLink
  const softReason = !reason || reason === 'NEED_CALIBRATION'
  let beltNote = '', beltCross = 'none'
  if (vt.key === 'falsetto' && BL && softReason && isFinite(feat.beltZ) && feat.beltAligned) {
    const bz = feat.beltZ, az = air.available ? air.z : null
    if (az != null) {
      if (bz > BL.zThresh && az > M.airflow.zThresh) {
        conf = confUp(conf, BL.confStep)
        beltCross = 'agree'
        beltNote = '｜腰带×音频双通道一致：腹压快塌 + 声门漏气（置信度 +1 档，强佐证，不进判定）'
      } else if (az > M.airflow.zThresh) {
        beltCross = 'supported'
        beltNote = '｜有支撑干预：声门漏气但腹压速率不突出（气声但撑住了，不降结论）'
      } else if (bz > BL.zThresh) {
        beltCross = 'belt_only'
        beltNote = '｜塌陷可能来自支撑而非唱法：腹压快塌但声门漏气不突出'
      } else {
        beltCross = 'neither'
        beltNote = '｜腰带与音频两侧均无高漏气佐证'
      }
    }
  }
  dims.beltZ = isFinite(feat.beltZ) ? feat.beltZ : 0
  dims.beltAligned = !!feat.beltAligned
  return { ok: ok, hit: hit, dev: dev, why: why + beltNote, reason: reason,
    confidence: conf, dims: dims, head: head, air: air,
    belt: { z: isFinite(feat.beltZ) ? feat.beltZ : null,
      slope: isFinite(feat.beltSlope) ? feat.beltSlope : null,
      aligned: !!feat.beltAligned, cross: beltCross, note: beltNote } }
}

/* 启发式「倾向 + 依据」：三项参考区间命中 ≥2 即倾向符合，否则列出偏离项。
   ★ 明确不是准确率、不是唱法对错判决。 */
/* ★ v42 按音分析：先判有没有唱出东西 → 估唱句速度 → 按每个音的持续段取稳态谱。
   解决「固定 0.1s 一帧可能截在呼吸声 / 字的中间，把气流噪声误判成假声」。
   全部只用谱矩阵已有行 + 相对自身最大值的门限，不重跑 FFT。 */

/* ═══════════════════════════════════════════════════════════════
   ★ v61 字边界层：把「音」再切一层「字」。
   旧 analyzeNotes 只靠能量门 + 能量跃升切音；同音高、同唱法、legato 唱四个字时
   能量一路平稳，整段被合成一个 span（用户实测 3.0~4.6s 四个字识别成一个）。
   音高与唱法没变恰恰说明不能用它们切字 —— 字边界是第三条线索：
   字头辅音或元音切换会在 20ms 细包络留下 20~80ms 能量谷，
   并改变谱形（airNoise 偏离段内中位；centroid 跳变只作强度加分）。
   关键物理依据：字头辅音是「有能量的宽带噪声」，会把高频噪底填住，
   故 airNoise 相对中位是中等偏离；单纯「松了一下/抖了一下」是整体音量
   塌陷，高频直接掉到谱底（DB_FLOOR），偏离量级大得多。所以取偏离的
   上下界区间，双条件齐备才切，不会把局部松抖误当字边界。
   全部读已算好的 envelope / frames.feat，零新增 FFT、零新增库、零联网。
   音乐学前提：字、音、唱法是三层独立概念（syllabic / neumatic / melisma），
   字边界是最常见的换档窗口，但不是唱法边界，故另给字内漂移提示。
   所有阈值文献未给端侧值，标「需自行采标定」。
   ═══════════════════════════════════════════════════════════════ */
const SYLL = {
  minMs: 150,        // 最小字长：短于此的碎段不切（需自行采标定）
  dipRatio: 0.72,    // 谷深 ≤ 段内包络中位 × 该值
  dipHalfMs: 40,     // 谷半宽上限（局部最小判定）
  airDelta: 8,       // 谷附近 |airNoise − 段内中位| 下界（q 为 dB×10 尺度，8≈0.8dB）
  airMax: 60,        // 上界：偏离过大 = 整体音量塌陷/谱底，不是有能量的字头辅音
  centJump: 0.03,    // 谷附近 centroid 相对段内中位跳变（3%）
  edgeMs: 100,       // 音层首尾留白，不在首尾找谷（挡掉句尾静音边界假谷）
  rhythmTol: 0.45,   // 节奏均匀性：间隔变异系数上限
  consonantMs: 60    // 辅音段 ≥ 此长度才走 ONSET_CONSONANT_MASKED
}
function splitSyllables(spans, frames, envelope, envMs, stepMs) {
  const em = envMs || 20, env = envelope || new Float32Array(0)
  const out = [], cues = []
  spans.forEach(sp => {
    const A = sp[0], B = sp[1]
    const t0 = frames[A].t, t1 = frames[B].t + stepMs
    const i0 = Math.max(0, Math.floor(t0 / em))
    const i1 = Math.min(env.length - 1, Math.ceil(t1 / em))
    const seg = i1 >= i0 ? env.slice(i0, i1 + 1) : new Float32Array(0)
    const med = k => {
      const v = frames.slice(A, B + 1).map(f => f.feat[k])
        .filter(x => isFinite(x)).sort((x, y) => x - y)
      return v.length ? v[Math.floor(v.length / 2)] : 0
    }
    const midAir = med('airNoise'), midCent = med('centroid')
    const es = Array.from(seg).filter(x => isFinite(x)).sort((x, y) => x - y)
    const eMed = es.length ? es[Math.floor(es.length / 2)] : 0
    const dHalf = Math.max(1, Math.round(SYLL.dipHalfMs / em))
    const eEdge = Math.round(SYLL.edgeMs / em)
    const cands = []
    if (eMed > 1e-9 && i1 - i0 > 4) {
      for (let i = eEdge; i < seg.length - eEdge; i++) {
        if (seg[i] > eMed * SYLL.dipRatio) continue
        let local = true
        for (let j = Math.max(0, i - dHalf); j <= Math.min(seg.length - 1, i + dHalf); j++)
          if (seg[j] < seg[i]) { local = false; break }
        if (!local) continue
        const tMs = (i0 + i) * em
        /* 佐证：谷附近谱帧的谱形变化，偏离量须落在「有能量的辅音」区间。
           实测含辅音字界偏离约 16（dB×10），纯音量塌陷约 181，据此分界。 */
        const near = frames.filter(f => Math.abs(f.t - tMs) <= SYLL.dipHalfMs + stepMs)
        const airUp = near.some(f => isFinite(f.feat.airNoise) &&
          Math.abs(f.feat.airNoise - midAir) > SYLL.airDelta &&
          Math.abs(f.feat.airNoise - midAir) < SYLL.airMax)
        const centUp = near.some(f => isFinite(f.feat.centroid) && midCent > 0 &&
          Math.abs(f.feat.centroid - midCent) / midCent > SYLL.centJump)
        /* 主佐证必须是「有能量的字头辅音」区间；centroid 跳变只作强度加分，
           不单独触发——实测纯音量塌陷的 centroid 偏移与真字界几乎相同，
           没有判别力（元音切换另说，已在边界里如实写明会漏切）。 */
        if (airUp) cands.push({ tMs: tMs, air: airUp, cent: centUp,
          strength: (centUp ? 0.5 : 0) + (eMed > 0 ? 1 - seg[i] / eMed : 0) })
      }
    }
    /* 最小字长 + 节奏均匀性：按强度贪心保留，再削掉破坏均匀性的孤立候选 */
    let keep = cands.slice().sort((x, y) => y.strength - x.strength)
      .reduce((acc, c) => {
        if (acc.every(k => Math.abs(k.tMs - c.tMs) >= SYLL.minMs)) acc.push(c)
        return acc
      }, []).sort((x, y) => x.tMs - y.tMs)
    if (keep.length >= 3) {
      for (let pass = 0; pass < 2; pass++) {
        const gaps = keep.slice(1).map((c, i) => c.tMs - keep[i].tMs)
        if (!gaps.length) break
        const m = gaps.reduce((a, b) => a + b, 0) / gaps.length
        const cv = Math.sqrt(gaps.reduce((a, b) => a + (b - m) * (b - m), 0) / gaps.length) / Math.max(1, m)
        if (cv <= SYLL.rhythmTol) break
        let worst = 0
        gaps.forEach((g, i) => { if (Math.abs(g - m) > Math.abs(gaps[worst] - m)) worst = i })
        keep.splice(worst + 1, 1)
      }
    }
    /* 谷时刻 → 谱帧索引；字首尾仍沿用原音层边界 */
    const cuts = keep.map(c => {
      let k = A
      for (let i = A; i <= B; i++) if (frames[i].t <= c.tMs) k = i
      return { k: Math.min(B, Math.max(A + 1, k)), tMs: c.tMs, air: c.air, cent: c.cent }
    }).filter(c => c.k > A && c.k <= B)
    let p = A
    cuts.forEach(c => {
      if (c.k - p < 2) return
      out.push([p, c.k - 1]); cues.push({ tMs: c.tMs, air: c.air, cent: c.cent, split: true })
      p = c.k
    })
    if (B - p + 1 >= 2) out.push([p, B])
    else if (out.length) { const last = out[out.length - 1]; last[1] = B }
  })
  return { spans: out, cues: cues, splitCount: Math.max(0, out.length - spans.length) }
}

/* ★ v61 起音层从「浊音起始」算起，不从字首算：
   字首辅音是宽带噪声/低谐波，若把辅音段计入 0–150ms 起音窗，
   rise/lead 会被系统性拉长 → 每个字都被判成软起音。
   辅音噪声本身能量不为零（能量门分不出浊音），故改找「字首能量谷后的回升点」：
   前 120ms 内的细包络局部最小 = 辅音/字间谷，谷后回升到稳态峰 80% 即元音起振。 */
function voicedStartMs(env, t0Ms, t1Ms, envMs, noise, spanPeak) {
  const em = envMs || 20
  const a = Math.max(0, Math.floor(t0Ms / em))
  /* ★ v61 短字（<500ms）护栏带为空，若沿用 steadyT0 会让窗口长度=1；
     故改以字尾与 300ms 起音上限为界，保证能找到谷后回升点。 */
  const b = Math.max(a, Math.min(Math.floor(t1Ms / em), Math.floor((t0Ms + 300) / em)))
  const win = env.slice(a, Math.min(env.length, b + 1))
  if (win.length < 3) return t0Ms
  const floor = (noise && noise.usable && noise.floorRms > 0) ? noise.floorRms * 3 : 0
  const gate = Math.max(floor, (spanPeak || 0) * 0.10, 1e-6)
  const head = Math.min(win.length, Math.round(120 / em))
  let mi = 0
  for (let k = 1; k < head; k++) if (win[k] < win[mi]) mi = k
  let peak = 1e-9
  for (let k = 0; k < win.length; k++) if (win[k] > peak) peak = win[k]
  for (let k = mi + 1; k < win.length; k++)
    if (win[k] >= Math.max(gate, peak * 0.8)) return (a + k) * em
  const back = (a + mi) * em
  return back > t0Ms ? back : t0Ms
}

function analyzeNotes(rows, stepMs, envMs, envelope, noise, cfg) {
  /* ★ v77 频带表按本句 cfg（原生 SR / F_MAX）生成，不再读全局 AUDIO_CFG */
  const C = cfg || { SR: AUDIO_CFG.sampleRate, F_MIN: AUDIO_CFG.F_MIN,
    F_MAX: AUDIO_CFG.F_MAX, BINS: AUDIO_CFG.LOG_BINS, FFT_N: AUDIO_CFG.FFT_N,
    LOG_SKEW: AUDIO_CFG.LOG_SKEW, LOG_GAMMA: AUDIO_CFG.LOG_GAMMA }
  const bt = VP.bandTable(C)
  const frames = rows.map(r => {
    const a = String(r).split('|')
    const q = a.length > 6 ? a[6].split(',') : []
    return { t: Number(a[0]) * 1000, rms: Number(a[1]) || 0,
      feat: Object.assign({ f0: Number(a[2]), h12: Number(a[3]),
        tilt: Number(a[4]), harm: Number(a[5]) }, bandFeatures(q, bt),
        { airNoise: noiseFloorOf(q, bt) }) }
  })
  if (!frames.length) return { notes: [], nps: 0, medDur: 0, totalMs: 0 }
  let mx = 1e-9
  frames.forEach(f => { if (f.rms > mx) mx = f.rms })
  const gate = mx * 0.032
  frames.forEach(f => { f.voiced = f.rms > gate })
  /* 3 点中值平滑，抑制单帧毛刺造成假 onset */
  const sm = frames.map((f, i) => [frames[Math.max(0, i - 1)].rms, f.rms,
    frames[Math.min(frames.length - 1, i + 1)].rms].sort((x, y) => x - y)[1])
  /* 连续有声段 */
  const segs = []; let st = -1
  for (let i = 0; i <= frames.length; i++) {
    const on = i < frames.length && frames[i].voiced
    if (on && st < 0) st = i
    if (!on && st >= 0) { segs.push([st, i - 1]); st = -1 }
  }
  /* 段内按能量跃升（起音）拆成单个音；太短的碎段直接丢（呼吸/噪声） */
  const spans = []
  segs.forEach(sg => {
    const a = sg[0], b = sg[1]
    if (b - a + 1 < 2) return
    let p = a
    for (let i = a + 2; i <= b - 1; i++) {
      const prev = (sm[i - 1] + sm[i - 2] + sm[i - 3 >= a ? i - 3 : a]) / 3
      const jump = sm[i] > Math.max(prev * 1.7, mx * 0.10) && sm[i] > sm[i - 1] * 1.35
      if (jump && i - p >= 2) { spans.push([p, i - 1]); p = i }
    }
    if (b - p + 1 >= 2) spans.push([p, b])
  })
  /* ★ v61 音层 → 字层：同音高/同唱法的连续多字在这里被拆开。
     字边界只由能量谷 + 谱线索决定，不看 F0（同音高正是本 case）。 */
  const split = splitSyllables(spans, frames, envelope, envMs, stepMs)
  const syllSpans = split.spans.length ? split.spans : spans
  const cueAt = {}
  split.cues.forEach(c => { if (c.split) cueAt[Math.round(c.tMs)] = c })
  /* ★ v44 双窗口：稳态层仍取中间 60%（判厚薄/喉位代理），
     起音层另取首超噪底帧起 0–300ms（判硬/平衡/软），中间护栏带弃用。
     ★ v61 起音窗口起点改为浊音起始，字首辅音段不计入起音指数。 */
  const keys = ['f0', 'h12', 'tilt', 'harm', 'alpha', 'h1a3', 'gain24', 'centroid', 'cpp']
    .concat(VOICE_MODEL.airflow.features)
  const notes = syllSpans.map((sp, idx) => {
    const a = sp[0], b = sp[1], cnt = b - a + 1
    const lo = a + Math.floor(cnt * 0.2), hi = b - Math.floor(cnt * 0.2)
    const pick = frames.slice(lo, Math.max(lo + 1, hi + 1))
    const med = k => { const v = pick.map(f => f.feat[k]).sort((x, y) => x - y); return v[Math.floor(v.length / 2)] }
    const feat = {}
    keys.forEach(k => { feat[k] = med(k) })
    /* ★ v47 起音门控：剔除起音后 80~150ms，把 aspirate 湍流与稳态漏气分开。
       只取浊音帧的 CPP；门控后帧不足就标污染，起音气声绝不进稳态气流代理。
       剔除窗长文献未给，VOICE_MODEL.airflow.gateMs 需自行采标定。 */
    const gateMs = VOICE_MODEL.airflow.gateMs[0]
    const airPick = pick.filter(f => f.voiced && f.t >= frames[a].t + gateMs)
    const airSrc = airPick.length >= VOICE_MODEL.airflow.minFrames ? airPick : pick.filter(f => f.voiced)
    const airMed = k => {
      const v = airSrc.map(f => f.feat[k]).filter(x => isFinite(x)).sort((x, y) => x - y)
      return v.length ? v[Math.floor(v.length / 2)] : NaN
    }
    feat.airNoise = airMed('airNoise')
    feat.airCppV = airMed('cpp')
    feat.airGated = airPick.length >= VOICE_MODEL.airflow.minFrames
    /* ★ v52 每音帧级 SNR：稳态窗 RMS 中位 / 句内静音噪底，只供 noteWeight 降权。
       噪底不可用时给 NaN → 不降权（绝不凭空惩罚）。不改谱矩阵、不改判定式。 */
    const rmsPick = pick.map(f => f.rms).sort((x, y) => x - y)
    const rmsMed = rmsPick[Math.floor(rmsPick.length / 2)] || 0
    feat.snrDb = (noise && noise.usable && noise.floorRms > 0 && rmsMed > 0)
      ? 20 * Math.log10(rmsMed / noise.floorRms) : NaN
    /* ★ v61 字内前后半特征：供「字内倾向漂移」提示用，不参与 ok 判定 */
    const halves = [frames.slice(a, Math.max(a + 1, a + Math.floor(cnt / 2))),
      frames.slice(a + Math.floor(cnt / 2), b + 1)].map(hf => {
      const hm = k => { const v = hf.map(f => f.feat[k]).filter(x => isFinite(x))
        .sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : 0 }
      const h = {}; keys.forEach(k => { h[k] = hm(k) })
      h.onset = { valid: false, consonant: false }; h.airGated = true
      return h
    })
    /* 稳态窗起点 = 护栏带终点；起音层走 20ms 细包络，不碰 100ms 谱帧 */
    const envAll = envelope || new Float32Array(0)
    const spanPeak = Math.max.apply(null, [1e-9].concat(
      Array.from(envAll.slice(Math.floor(frames[a].t / (envMs || 20)),
        Math.ceil((frames[b].t + stepMs) / (envMs || 20))))))
    const vStart = voicedStartMs(envAll, frames[a].t, frames[b].t + stepMs,
      envMs, noise, spanPeak)
    const onset = extractOnsetWindow(envAll, vStart,
      frames[lo] ? frames[lo].t : frames[a].t, envMs, feat.f0, frames[a].feat.harm)
    /* ★ v61 字首确有 ≥60ms 辅音段（SYLL.consonantMs）→ 走既有 ONSET_CONSONANT_MASKED 拒绝态，
       不让辅音把起音层推向软起音；起音窗口本身仍从浊音起始算。 */
    const cue = cueAt[Math.round(frames[a].t)] ||
      Object.keys(cueAt).map(k => cueAt[k]).find(c => Math.abs(c.tMs - frames[a].t) < stepMs * 1.5)
    const consonantMs = vStart - frames[a].t
    if (cue && cue.air && consonantMs >= SYLL.consonantMs && onset.valid) onset.consonant = true
    feat.voicedFromMs = vStart
    feat.consonantPrefixMs = consonantMs
    /* 挂在 feat 上 → voiceTendency(feat, vt) 历史签名零改动即可消费起音层 */
    feat.onset = onset
    return { idx: idx, t0: frames[a].t, t1: frames[b].t + stepMs,
      dur: cnt * stepMs, frames: cnt, feat: feat, onset: onset, halves: halves,
      syllable: true, splitFrom: !!(cue && cue.split) }
  })
  const totalMs = frames.length * stepMs
  const durs = notes.map(n => n.dur).sort((x, y) => x - y)
  /* 速度按「实际唱段跨度」算，不被句尾放松/静音拉低 */
  const spanMs = notes.length > 1 ? (notes[notes.length - 1].t1 - notes[0].t0) : totalMs
  /* ★ v62 B5：原在此处用 VOICE_CTX.notes===notes 判一次再算 drift，但调用时
     VOICE_CTX 仍指向上一句，条件恒假 → 死代码。真实漂移由 _vpRecognize 在
     VOICE_CTX 就绪后按同一口径复算并覆盖 an.syll.drift（字边界≠唱法边界，
     passaggio / 元音修饰 / messa di voce 都能在长音内部换档，只作提示不改 ok）。 */
  return { notes: notes, nps: spanMs > 0 ? notes.length / (spanMs / 1000) : 0,
    medDur: durs.length ? durs[Math.floor(durs.length / 2)] : 0, totalMs: totalMs,
    spanMs: spanMs, syll: { splitCount: split.splitCount, cueCount: split.cues.length,
      drift: [], driftCount: 0 } }
}

/* 由「音」重算偏离清单（标注唱法改了之后复用） */
function devIssuesOfNotes(notes, vt) {
  return notes.filter(n => !voiceTendency(n.feat, vt).ok).map(n => {
    const t = voiceTendency(n.feat, vt)
    return { t0: n.t0, t1: n.t1, why: t.why,
      bands: devBandsOf(t).map(b => b.label).join('/'),
      label: (n.t0 / 1000).toFixed(1) + '~' + (n.t1 / 1000).toFixed(1) + 's · 第' +
        (n.idx + 1) + '字 (' + (n.dur / 1000).toFixed(2) + 's)' }
  })
}

/* ★ v50/v61 逐字判定表格：把原来一长串文字拆成结构化列，主页面用表格显示。
   数据全部来自 judge().dims，不新增任何计算/FFT，不改变判定结论。 */
/* ★ v54 起音列只显示三类；拒绝态统一「不可判定」，原因放在结论小字里，
   不再出现「边界 / 辅音 / 未测」这类看着像第四种起音的显示。 */
const VP_TABLE_LABELS = {
  ON: { HARD: '硬起音', ASPIRATE: '软起音', BALANCED: '舒起音' },
  TK: { THICK: '厚', THIN: '薄', STIFF: 'stiff', OVERLAP: '重叠', UNKNOWN: '未测' },
  LY: { HIGH: '偏高', NEUTRAL: '中性', LOW: '偏低', UNKNOWN: '未测' }
}
function vpTableOf(notes, vt, envMs) {
  return (notes || []).map(n => {
    const j = judge(n.feat, vt), d = j.dims || {}
    const L = VP_TABLE_LABELS
    return {
      key: 'n' + n.idx,
      no: '第' + (n.idx + 1) + '字',
      time: (n.t0 / 1000).toFixed(1) + '~' + (n.t1 / 1000).toFixed(1) + 's',
      onset: L.ON[d.onset] || '不可判定',
      onsetWhy: d.onsetReject || '',
      fold: L.TK[d.thick] || d.thick || '未测',
      larynx: L.LY[d.larynx] || d.larynx || '未测',
      air: (d.airZ || 0).toFixed(2),
      ok: !!j.ok,
      state: j.ok ? '✅ 符合' : '⚠ 偏离',
      bands: j.ok ? '' : (devBandsOf(j).map(b => b.label).join('/') +
        (d.onsetReject ? '；起音不可判定：' + d.onsetReject : '')),
      cursor: Math.round(n.t0 / (envMs || 20)),
      cls: j.ok ? 'vp-tr-ok' : 'vp-tr-bad'
    }
  })
}

function voiceTendency(feat, vt) {
  /* ★ v44：绝对区间判据整体废弃，委托三维度 judge。
     保留历史签名，所有既有调用点（唱法判定链路 / 侦错 / 实时诊断）零改动。 */
  return judge(feat, vt)
}

/* ★ v35 唱法偏差 → 频谱上的频带。三项判据各对应一段物理频带：
   基频 = F0 搜索区；H1−H2 = 低次谐波/声带闭合区；谱倾斜 = 高频衰减区。
   用淡红（倾向不符）/ 淡橙（单项偏离但整体符合）竖带标出，不遮挡谱线。 */
const DEV_BANDS = {
  ONSET_NOISE:     { lo: 80,   hi: AUDIO_CFG.F_MAX, label: '起音气声/全带' },
  ONSET_LOWTRANS:  { lo: 80,   hi: 300,   label: '起音瞬态冲击' },
  SOURCE_THICK:    { lo: 80,   hi: 2500,  label: '声带模式/厚薄-stiff' },
  SOURCE_TENSE:    { lo: 1000, hi: 8000,  label: '1kHz以上能量(保留)' },
  RING_2_4K:       { lo: 2000, hi: 4000,  label: '明亮度(不可归因喉位)' },
  VOWEL_SPACE:     { lo: 300,  hi: 3000,  label: '元音空间偏移' }
}
function devBandsOf(tend, fMax) {
  if (!tend || !tend.dev || !tend.dev.length) return []
  const level = tend.ok ? 'warn' : 'bad'
  const fTop = fMax || AUDIO_CFG.F_MAX
  return tend.dev.map(d => {
    const b = DEV_BANDS[d.key]
    /* ★ v77 全带高亮跟随本句 Nyquist，且任何频带都不越过轴上限 */
    return { lo: b.lo, hi: Math.min(b.hi, fTop), label: b.label, level: level, text: d.text }
  })
}

/* RMS 包络（20ms 一格）：切句、定起收音点、校准脉冲都用它 */
function rmsEnvelope(pcm, sr) {
  const w = Math.max(1, Math.round(AUDIO_CFG.ENV_MS / 1000 * sr)), n = Math.max(1, Math.floor(pcm.length / w))
  const e = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let sq = 0
    for (let k = 0; k < w; k++) sq += pcm[i * w + k] * pcm[i * w + k]
    e[i] = Math.sqrt(sq / w)
  }
  return e
}

function normArr(a) {
  const o = new Float32Array(a.length)
  let m = 0
  for (let i = 0; i < a.length; i++) m += a[i]
  m /= Math.max(1, a.length)
  for (let i = 0; i < a.length; i++) o[i] = a[i] - m
  return o
}

/* ★ 3 秒「一二三 + 每下顶一下肚子」脉冲对齐。
   两侧都是 50Hz 包络，lag 扫描 -1~+1s 取归一化互相关峰；
   再数三个峰的差值中位数做置信校验，离散 >50ms 则判校准失败。 */
function pulseAlign(audioEnv, beltEnv) {
  const A = normArr(audioEnv), B = normArr(beltEnv)
  const hopHz = 1000 / AUDIO_CFG.ENV_MS
  const R = Math.round(hopHz)   // ±1s
  let bestLag = 0, bestV = -Infinity
  for (let lag = -R; lag <= R; lag++) {
    let v = 0, n = 0
    for (let i = 0; i < A.length; i++) {
      const j = i + lag
      if (j >= 0 && j < B.length) { v += A[i] * B[j]; n++ }
    }
    if (n > 20) { v /= n; if (v > bestV) { bestV = v; bestLag = lag } }
  }
  /* 三峰离散度校验 */
  const peaks = (arr, lim) => {
    const p = []
    for (let i = 2; i < arr.length - 2 && p.length < lim; i++) {
      if (arr[i] > arr[i - 1] && arr[i] >= arr[i + 1] && arr[i] > 0) {
        if (!p.length || i - p[p.length - 1] > hopHz * 0.35) p.push(i)
      }
    }
    return p
  }
  const pa = peaks(A, 3), pb = peaks(B, 3)
  let conf = '互相关'
  if (pa.length >= 3 && pb.length >= 3) {
    const d = [0, 1, 2].map(k => (pb[k] - pa[k]) * AUDIO_CFG.ENV_MS)
    d.sort((x, y) => x - y)
    const spread = d[2] - d[0]
    conf = spread <= 50 ? '三峰一致' : '三峰离散 ' + spread + 'ms'
    if (spread <= 50) return { lagMs: d[1], conf: conf, ok: true }
  }
  return { lagMs: bestLag * AUDIO_CFG.ENV_MS, conf: conf, ok: conf === '三峰一致' }
}

/* Int16 PCM chunks → Float32Array(-1..1) */
function pcmJoin(chunks) {
  let n = 0
  chunks.forEach(c => { n += c.byteLength / 2 })
  const out = new Float32Array(n)
  let k = 0
  chunks.forEach(c => {
    const a = new Int16Array(c)
    for (let i = 0; i < a.length; i++) out[k++] = a[i] / 32768
  })
  return out
}

/* 腰带序列重采样成 50Hz 包络，供脉冲对齐 */
function beltEnvelope(frames, hz) {
  const step = Math.max(1, Math.round(hz / (1000 / AUDIO_CFG.ENV_MS)))
  const n = Math.floor(frames.length / step), e = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let mx = -Infinity, mn = Infinity
    for (let k = 0; k < step; k++) {
      const v = frames[i * step + k] ? (frames[i * step + k].f || 0) : 0
      if (v > mx) mx = v; if (v < mn) mn = v
    }
    e[i] = mx - mn
  }
  return normArr(e)
}

Page({
  data: {
    connected: false,
    deviceId: '', serviceId: '', charId: '',
    nearby: [], scanMsg: '',
    /* 0=未连接 1=已连接待归零 2=已归零待就绪 3=已就绪可练习 */
    phase: 0,
    currentForce: '0', unit: 'counts',
    absForce: '--', absUnit: 'ΔR counts', absOk: false, absHint: '',
    recording: false, calibrating: false,
    /* ★ v91 暂停/结束态：暂停可继续，结束本段后必须先清空才能再记录 */
    paused: false, segEnded: false,
    frameCount: 0, frameHz: '0.0', expectHz: 160, recSec: '0',
    lagHint: '', mtuHint: '', perfHint: '', sgHint: '',
    peak: '0', average: '0', baseline: '--', tareText: '--', slope: '--',
    rawR: '--', deltaR: '--', bSrc: '固件', signTxt: '+', fixKg: '1.00', diagTip: '',
    ampRef: '未校准', calCycles: 0,
    canvasW: 320, scrollLeft: 0, followHint: '自动跟随最新 · 视窗 10s',
    spanSec: DEFAULT_SPAN, zoomOptions: ZOOM_SPANS, zoomHint: '视窗 10s · 窗内逐点绘制',
    yHi: '1.0', yUnit: 'kg', yLo: '-1.0',
    modes: UI_MODES,
    modeIdx: -1, modeKey: '', modeLabel: '未选择', modeDesc: '',
    sampleMode: false, judgeOn: false,
    freqModal: false, freqOptions: FREQ_OPTIONS, freqHz: 0, freqLabel: '', freqSwitching: false,
    baselineInfo: '',
    segId: 0, segLog: [], segLogText: '',
    subject: 'S1', trial: 1,
    verdict: '', verdictTitle: '', verdictDetail: '', verdictClass: 'mute',
    judged: false, segList: [], segSummary: '', previewHint: '',
    purpose: 'monitor',
    stepHint: '第 1 步：点「连接腰带」（当前显示 kg）',
    /* v34 唱法判定 */
    voiceModal: false, voiceTypes: VOICE_TYPES,
    voiceStage: 'idle',      // idle / cal / sing / done
    voiceTypeLabel: '', voiceHint: '', voiceAlignText: '',
    voiceCursor: 0, voiceCursorMax: 0, voiceCursorText: '0.0s',
    voiceSummary: '', voiceTendencyText: '', voiceIssues: [],
    voiceSpecOn: false,
    /* v35 频谱侦错模式：开才显示唱法偏差，关掉就是正常谱线 */
    voiceDebug: true, voiceDevIssues: [], voiceDevBars: [], voiceDurMs: 0,
    /* v36 声音指纹采集（同一个页面，弹窗内完成，全程本地） */
    vpModal: false, vpTypes: VOICE_TYPES.map(v => v.label), vpTypeIdx: 0,
    vpNote: '', vpHint: '', vpInfo: '', vpAcousticText: '', vpStage: 'idle', vpLocalSize: '', vpBusy: false,
    /* ★ v51 选填元数据（不参与判定）+ 句级证据分配结论 */
    vpGender: '', vpVoicePart: '', vpEvidenceText: '',
    /* ★ v52 噪底提示 / 60Hz 高通开关（默认关，与已采数据口径一致） */
    vpNoiseText: '', vpHpOn: AUDIO_CFG.vpHighPassDefault,
    /* ★ v54 频谱卡上方两行（canvas 外） */
    vpSpecInfoText: '', vpSpecDevText: '', voiceSpecInfoText: '', voiceSpecDevText: '',
    /* v37 识别 + 纠错 */
    vpRecText: '', vpRecWhy: '', vpConflict: false, vpRecIdx: -1,
    vpDevIssues: [], vpAction: '',
    /* v38 录音授权：错误时才出现「去开启麦克风权限」 */
    vpNeedAuth: false, voiceNeedAuth: false,
    /* v39 唱法识别内嵌频谱截面视图 */
    vpSpecOn: false, vpCursor: 0, vpCursorMax: 0, vpCursorText: '0.0s',
    /* ★ v50 侦错固定常开（无切换入口）；逐音判定表格 */
    vpDebug: true, vpDevBars: [], vpSpecHint: '', vpTableRows: [],
    /* v42 按音分析结论（主页面） */
    vpSpeedText: '',
    /* v43 播放与实时诊断 */
    vpPlaying: false, vpNowText: '', vpPlayDiag: '',
    /* v44 三维度结论 / v46 stiff 声带模式口径 / 个人基线 */
    vpDimsText: '', vpRejectText: '', vpCalText: '',
    /* ★ v64 假声专项气息联动提示（主页面常驻行，无联动也写明原因） */
    vpBeltText: '',
    /* ★ v65 四类个人基准（可选） */
    vpBaseModeIdx: -1, vpBaseModeText: '', vpBaseStatusText: '', vpTypeBaseText: '',
    vpBaseChips: [], vpBaseCapturing: false, vpBaseCaptureLabel: '',
    /* ★ v67 规则/基准占比滑条（本地缓存跨句保留） */
    vpBaseWeightPct: 50, vpBaseWeightText: '规则 50% ／ 基准 50%',
    /* ★ v69 云端基准库：列表只放展示字段，原始文档存页面实例 V.cloudDocs，不进渲染层 */
    vpCloudReady: false, vpCloudText: '云端：未连接（本地基准仍可正常用）',
    vpCloudList: [], vpCloudName: '', vpCloudActive: '',
    vpCloudMismatch: '',
    /* ★ v78 即时音高曲线（唱歌模式自动开话筒；曲线只显示不判定） */
    pitchOn: false, pitchNowText: '', pitchAlignText: '', pitchHint: '', pitchNeedAuth: false,
    /* ★ v90 冻结态：停止记录/结束本关后保留已采轨迹供回看，与「关闭音高」彻底清场分开 */
    pitchFrozen: false, pitchFrozenText: '', pitchFrozenHint: '',
    pitchLabelOn: true, pitchLabelLast: '',
    vpFoldLabel: 'stiff＝薄模式的绷紧型显示标签（不进硬判定；基频已退出判别）'
  },

  _canvas: null, _ctx: null, _cssW: 0, _cssH: 0, _viewW: 320,
  _chartTimer: null, _scanTimer: null, _foundOn: false, _listenerOn: false,
  _frames: [], _shortBuf: [], _lastR: 0, _b: 0,
  _bFix: 0, _signFix: 1,
  _TARE0: null, _R0: null, _ampRef: 0,
  _peak: -Infinity, _sum: 0, _count: 0,
  _autoFollow: true, _lastYTxt: '',
  _winT0: 0, _touchX: null, _touchT0: 0, _touchY: null,
  _lastUi: 0, _hzMark: 0, _hzCount: 0, _hzVal: 0,
  _recStartWall: 0, _analysis: null, _baseline: null,
  /* ★ v91 暂停记账：固件 seq 时间轴不停，恢复时把暂停段从【入库 t】里扣掉，
     保证 _frames 时间轴连续；wall_ms 仍记真实墙钟，诊断用 tBase 原值不受影响。 */
  _pauseSkipT: 0, _pauseLastDevT: null /* 暂停前最后入库点的设备时刻 */, _pauseActive: false,
  _pauseResumePending: false, _pauseAtWall: 0,
  _segId: 0, _segStartT: 0, _segLog: [], _segStartPending: false,
  _tOrigin: 0,          // 旧格式兼容：本次录制第一帧墙钟，把 t 变成相对毫秒
  _shortHead: 0,        // _shortBuf 的过期头指针（避免高帧率下每点 shift）
  _pktSeq: 0,           // 旧 v6 小包序号（兼容路径用）
  _sampleDtMs: SAMPLE_DT_MS,   // 点间隔（帧头下发，正常 3.125）
  _packDtMs: PACK_DT_MS,       // 旧 v6 小包间隔
  _expectHz: EFF_HZ,           // 期望采样点/秒（入库档 160Hz；固件仍 320SPS 全量发）
  _tAccum: 0,                 // 旧 v6 累积时间轴
  /* ★ v7 批状态：时间轴严格按 batchSeq×BATCH_MS + 批内点序号×sampleDtMs 重建，
     丢批/丢帧都会留下正确的时间空洞，不会把两段波形粘在一起造成误判。 */
  _batchMs: BATCH_MS,      // ★ 帧周期 120ms（栅格对齐常量，不由 dt×BATCH_N 推算）
  _batchSeq: -1,           // 当前帧序号；-1 = 还没收到第一帧
  _bigSeen: false,         // 是否收到过 172B 大帧（MTU 生效标志）
  _mtuHint: '',            // MTU / 协议诊断提示
  _lostBatches: 0,         // 帧序号跳变计数（整批丢失）
  _wall0: 0, _tAcc0: 0,       // 增量滞后基准：锚定时的墙钟 + 对应时间轴值
  _lagMs: 0, _lagSkip: 0,     // 增量滞后（ms）/ 兼容旧字段
  /* ★ 绝对年龄锚：只在【连接首帧 / 固件重启】建立，运行中不挪动（只读诊断用）。
     ageMs = 收到时刻 - 该 seq 本该被采到的时刻，真实反映「这帧是多久前的数据」。
     旧 lag 是增量（锚点会吸收恒定偏移），测不出已经堆了 10 秒的队列。 */
  _ageWall0: 0, _ageSeq0: 0, _ageMs: 0,
  _dropLeft: CATCHUP_MAX_DROP, _dropTotal: 0, _dropHealthy: 0,
  _ageHist: [], _ageSlopeMs: 0, _ageGrowing: false,
  _baseCache: 0, _baseCacheT: 0,
  /* ★ 延迟分段探针：只记 O(1) 时间戳，1Hz 才汇总，绝不在回调里排序/重活 */
  _diag: {
    gap: [], proc: [], ui: [], draw: [], rx: {},
    tArrive: 0, tSet: 0, lastArrive: 0, lastRep: 0, n: 0
  },
  _plotInfo: null, _drawSkip: 0,   // 上次绘制信息 / 超预算后的让路计数
  _cfgSeen: false,             // 是否收到过首帧（参数协商完成标志）
  _lagHint: '',                // 界面滞后提示
  _fwSign: 1,           // 配置包下发的固件 signDir（仅诊断，固件已翻正，手机不二次翻向）
  _yLo: -1.0, _yHi: 1.0,
  _connecting: false, _charIsData: undefined, _bFixWarned: false,
  _lastLongHint: 0, _pendingFreq: null,
  _nearby: [], _scanPoll: null, _scanRetry: null, _scanPhase: 0,
  /* ★ v34：录音状态全在实例字段，不进 setData；回调里只 push ArrayBuffer，零计算 */
  _voice: {
    stage: 'idle', type: null, rec: null,
    chunks: [], calPcm: null, beltStart: 0, lagMs: 0, conf: '',
    frames: [], issues: [], cursor: 0, pcm: null, timer: null, specCtx: null
  },
  /* v36：采集状态不进 setData；rec 与 v34 共用 wx.getRecorderManager() 单例（见 _ensureRecorder） */
  _vp: { stage: 'idle', chunks: [], timer: null, localPath: '', busy: false,
    fp: null, cfg: null, rec: null,
    specCtx: null, specW: 0, specH: 0, cursor: 0,
    waveCtx: null, waveW: 0, waveH: 0,
    /* v43 本地回放 */
    playPath: '', audio: null, playing: false, playTimer: null,
    playReady: false, pendingSeek: null, playDiag: [], gen: 0 },

  /* ★ v80 音高状态全在实例字段，不进 setData；pts 上限 12000（约 200s）。
     ring = win + ringExtraHops×hop（v81 ≈ 2.08s），保证卡顿期间窗口仍完整。 */
  _pitch: { on: false, gen: 0, pts: [], ring: null, ringN: 0, carry: null,
    inN: 0, decN: 0, evalN: 0, t0: 0, last: null, dirty: false,
    bucket: [],      /* ★ v82 4 票汇总箱 */
    hpX: 0, hpY: 0,  /* ★ v83 25Hz 连续高通状态（零分配） */
    holdF0: 0, holdT: 0, holdN: 0,  /* ★ v83 置信保持 */
    med: [], ema: 0, jumpN: 0,      /* ★ v83 中值 / EMA / 大跳计数 */
    /* ★ v92 录音时长续接：平台 duration 最大 600000ms，到点自动 stop，
       故到点后自动续录；recGen 与代次守卫一起防止手动停掉后误续录。 */
    recGen: 0, restartAt: 0, restarts: 0, pauseHadPitch: false,
    pumpTimer: null }, /* ★ v83 独立 DSP 时钟句柄 */

  PAD_L: 16, PAD_R: 16,

  /* ★ v83 真实环境：把独立 DSP 时钟挂到逻辑层 setInterval */
  _installPitchClock() {
    this._pitchTimerSet = (fn, ms) => setInterval(fn, ms)
    this._pitchTimerClear = (id) => clearInterval(id)
  },
  onLoad() {
    this._installPitchClock()   /* ★ v83 独立 DSP 时钟工厂只需装一次 */
    this._vpInitWeight()      /* ★ v67 规则/基准占比滑条初值 */
    this._vpBaseChips()       /* ★ v73 四类按钮三态（白/红/绿） */
    this._vpCloudInit()       /* ★ v69 云端基准库（可选，失败不影响本地） */
    this._baseline = readBaseline()
    const bf = Number(wx.getStorageSync(BFIX_KEY) || 0)
    if (isFinite(bf) && bf > 0) { this._bFix = bf; this._b = bf }
    const sg = Number(wx.getStorageSync(SIGN_KEY) || 1)
    this._signFix = sg < 0 ? -1 : 1
  },
  onReady() { this.measureView(); this.registerBLEListener() },
  onUnload() { this._pitchStop(); if (this._vp) { this._vp.cloudGen = (this._vp.cloudGen || 0) + 1;
    this._vpStopRec(); this._vpStopPlay(true) } this.disconnect() },

  isCal() { return this._b > 0 },
  /* 自适应精度：换 ADC 初期 kg 可能是 0.00x 量级，
     固定 toFixed(2) 会把它显示成「0.00」，看起来像没关联到 R。
     小于 0.1 一律给 4 位小数，让数值变化立刻显形。 */
  fmtKg(v) {
    if (!isFinite(v)) return '0'
    const a = Math.abs(v)
    if (a < 0.1) return v.toFixed(4)
    if (a < 1) return v.toFixed(3)
    return v.toFixed(2)
  },
  fmtVal(v) { return this.isCal() ? this.fmtKg(v) : String(Math.round(v)) },

  /* ---------- 四步初始化状态机 ---------- */
  _stableWin() {
    const now = Date.now()
    const win = this._shortBuf.slice(this._shortHead || 0).filter(x => x.t >= now - R0_WINDOW_MS)
    if (win.length < 5) return null
    const rs = win.map(x => x.R)
    const b = this._b > 0 ? this._b : B_FALLBACK
    const swingRaw = Math.max.apply(null, rs) - Math.min.apply(null, rs)
    /* 前后半窗口均值差：对「窗口里有多少采样点」不敏感，且抗单点毛刺。
       ★ 打包版拿的是原始点（旧版是 5 点平均），1.5s 窗里 240 点（160Hz）、
         极值摆幅天然比 64Hz 平均后大 2~3 倍，单看 swingRaw 会让「归零」永远点不动。 */
    const h = Math.floor(rs.length / 2)
    const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1)
    const driftRaw = Math.abs(mean(rs.slice(h)) - mean(rs.slice(0, h)))
    return { rs, medR: med(rs), swingRaw, driftRaw, swingKg: swingRaw / b }
  },
  /* 稳定性判据与显示量纲无关：始终用原始 counts 的「前后半均值差」为主判据。
     旧版 kg 模式走 swingKg <= STABLE_KG(0.12kg≈39550 counts)，在原始点上
     比 counts 模式松得多 —— 切回 kg 显示会让「就绪」静默放宽。统一成同一套。 */
  stableOK(w) {
    if (!w) return false
    const ref = this._TARE0 !== null ? Math.abs(w.medR - this._TARE0) : 0
    // 主判据用「前后半均值差」= 基线有没有在漂；极值差只兜底拦明显晃动/毛刺。
    return w.driftRaw <= Math.max(250, ref * 0.04) &&
           w.swingRaw <= Math.max(2500, ref * 0.30)
  },
  /* 当前力（kg）：就绪后相对 R0，就绪前相对 TARE0；仅供观察，不参与就绪判定。
     与 ingestPoint 的 kg 用同一 base / 同一 SIGN_DISPLAY，所以与主读数完全一致，
     不会再出现「相对空载」口径下那个 -1kg 的负数。 */
  absKgNow() {
    const base = this._R0 !== null ? this._R0 : this._TARE0
    if (base === null) return null
    const b = this._b > 0 ? this._b : B_FALLBACK
    const sgn = this._bFix > 0 ? this._signFix : 1
    return SIGN_DISPLAY * sgn * (this._lastR - base) / b
  },

  /* 第 2 步：平放桌面 → 归零（冻结空载零点 TARE0） */
  tareZero() {
    if (!this.data.connected) { wx.showToast({ title: '先连接腰带', icon: 'none' }); return }
    if (this.data.recording || this.data.calibrating) { wx.showToast({ title: '先结束当前记录', icon: 'none' }); return }
    const w = this._stableWin()
    if (!w) { wx.showToast({ title: '数据不足 1 秒，稍等再点', icon: 'none', duration: 2500 }); return }
    if (!this.stableOK(w)) {
      wx.showToast({ title: '桌面还有晃动（' + Math.round(w.swingRaw) + ' counts），放稳再点归零', icon: 'none', duration: 2500 }); return
    }
    this._TARE0 = w.medR
    this._R0 = null
    this.setData({
      phase: 2, tareText: String(Math.round(this._TARE0)),
      stepHint: '第 3 步：把腰带系到上腹（最上面一对腹肌），保持静止 1~2 秒后点「就绪」即归零（不校验预紧）',
      baseline: '--', verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: ''
    })
    wx.showToast({ title: '空载归零完成', icon: 'success' })
  },

  /* 第 3 步：就绪 = 直接把当前静止读数冻结为基线 R0（不校验 1kg 预紧） */
  beltReady() {
    if (!this.data.connected) { wx.showToast({ title: '先连接腰带', icon: 'none' }); return }
    if (this.data.phase < 2) { wx.showToast({ title: '先把腰带平放桌面点「归零」', icon: 'none', duration: 2500 }); return }
    if (this.data.recording || this.data.calibrating) { wx.showToast({ title: '先结束当前记录', icon: 'none' }); return }
    const w = this._stableWin()
    /* ★ 点「就绪」即归零：不校验 1kg 预紧、不判方向、也不拦晃动。
       只要求窗口里已有数据（取中位数用），medR 本身抗单点毛刺。
       之后读数/曲线/判定都是相对这个 R0 的 kg，b 与方向只用于换算。 */
    if (!w) { wx.showToast({ title: '数据不足 1 秒，稍等再点', icon: 'none', duration: 2500 }); return }
    this._R0 = w.medR
    this._frames = []; sgReset()
    this._baseline = readBaseline()
    this.syncYAxis()
    // 就绪后不启动空转的 chartLoop：绝对力由 BLE 回调的 10Hz setData 刷新，
    // 画布由 setData 回调里的 resizeAndDraw 画一次即可。
    this.setData({
      phase: 3, baseline: String(Math.round(this._R0)),
      stepHint: '初始化完成 ✅ 读数已归零，选一个模式即开始；勾「采样模式」则只记录不判定',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: ''
    }, () => this.resizeAndDraw())
    wx.showToast({ title: '就绪 · 当前值已归零为基线', icon: 'success' })
  },

  /* 重新初始化：保留蓝牙连接，清掉两次零点 */
  reinit() {
    if (this.data.recording || this.data.calibrating) {
      wx.showToast({ title: '先结束当前记录', icon: 'none' }); return
    }
    this.stopChartLoop()
    this._TARE0 = null; this._R0 = null; this._ampRef = 0
    this._frames = []; this._analysis = null; sgReset()
    this._segId = 0; this._segStartT = 0; this._segLog = []
    this._segStartPending = false; this._tOrigin = 0
    this._peak = -Infinity; this._sum = 0; this._count = 0
    this.setData({
      phase: this.data.connected ? 1 : 0,
      modeIdx: -1, modeKey: '', modeLabel: '未选择', modeDesc: '',
      judgeOn: false, absOk: false, absHint: '', absForce: '--',
      segId: 0, segLog: [], segLogText: '',
      baseline: '--', tareText: '--', ampRef: '未校准', calCycles: 0,
      recording: false, calibrating: false, paused: false, segEnded: false,
      frameCount: 0, recSec: '0',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '',
      stepHint: '第 2 步：把腰带平放桌面，不要受力，点「归零」'
    }, () => this.resizeAndDraw())
  },

  /* 采样模式开关：记录中不允许切，避免一段数据两种用途 */
  onSampleToggle(e) {
    if (this.data.recording) {
      // 受控 switch：只 setData 同值可能不触发重渲染，开关会「看起来切了」。
      // 先写成用户点的值、再立刻写回原值，强制视觉回弹。
      const cur = this.data.sampleMode
      this.setData({ sampleMode: !cur }, () => this.setData({ sampleMode: cur }))
      wx.showToast({ title: '先结束当前记录再切换', icon: 'none' }); return
    }
    const on = !!e.detail.value
    this.setData({ sampleMode: on, purpose: on ? 'sample' : (this.data.modeKey === 'sing' ? 'sing' : 'monitor') })
  },

  /* ---------- 画布（固定宽度视窗 + 逐点绘制） ----------
     画布宽度恒等于视窗宽度，X 轴跨度由 spanSec 决定（1~60s）。
     每次重绘只取当前窗内的帧，逐点 lineTo，无 step 抽样、无 2px 桶合并。 */
  spanMs() { return (this.data.spanSec || DEFAULT_SPAN) * 1000 },
  pxPerSec() {
    const W = this._cssW || this._viewW || 320
    return (W - this.PAD_L - this.PAD_R) / (this.data.spanSec || DEFAULT_SPAN)
  },
  gridSec() {
    const s = this.data.spanSec || DEFAULT_SPAN
    if (s <= 1) return 0.2
    if (s <= 2) return 0.5
    if (s <= 5) return 1
    if (s <= 10) return 2
    if (s <= 20) return 5
    return 10
  },
  /* 窗起点（ms，与 _frames.t 同时间轴）。
     跟随：右端贴最新点；回看：用拖动/定位冻结的 _winT0，夹在有效区间内。 */
  winT0() {
    const span = this.spanMs()
    if (!this._frames.length) return 0
    const first = this._frames[0].t, last = this._frames[this._frames.length - 1].t
    if (this._autoFollow) return last - span
    const lo = first - span * 0.1
    const hi = Math.max(lo, last - span * 0.1)
    return Math.max(lo, Math.min(hi, this._winT0))
  },
  /* 长录软提示：只提醒，不停止、不清空、不截断。
     微信 writeFile / openDocument / 转发对超大 CSV 有实际限制，长录建议分段导出。 */
  maybeLongHint() {
    const n = this._frames.length
    if (n < LONG_HINT_WIN) return
    if (this._lastLongHint > n) this._lastLongHint = 0   // 开新段后自动复位
    const step = EFF_HZ * 60   // 每 60 秒一次（按入库档 160 点/秒折算帧数）
    if (n - (this._lastLongHint || LONG_HINT_WIN - step) < step) return
    this._lastLongHint = n
    const sec = Math.round((this._frames[n - 1].t - this._frames[0].t) / 1000)
    wx.showToast({ title: '已录 ' + sec + 's，建议导出后再继续', icon: 'none', duration: 2500 })
  },
  measureView() {
    wx.createSelectorQuery().select('#chartScroll').fields({ size: true }).exec((res) => {
      if (res && res[0] && res[0].width) this._viewW = res[0].width
      this.setData({ canvasW: Math.max(this._viewW, 320) }, () => this.resizeAndDraw())
    })
  },
  resizeAndDraw() {
    wx.createSelectorQuery().select('#forceCanvas').fields({ node: true, size: true }).exec((res) => {
      if (!res || !res[0] || !res[0].node) return
      const canvas = res[0].node
      if (this._canvas !== canvas || !this._ctx) { this._canvas = canvas; this._ctx = canvas.getContext('2d') }
      canvas.width = Math.min(Math.round(res[0].width), MAX_CANVAS_W)
      canvas.height = res[0].height
      this._cssW = canvas.width; this._cssH = canvas.height
      this.drawChart()
    })
  },
  /* 自动跟随 → 回看的切换点：必须先把当前窗冻结下来，
     否则 _winT0 还是初始值 0，clamp 后会直接跳到数据最开头。 */
  freezeWindow() {
    if (this._autoFollow) { this._winT0 = this.winT0(); this._autoFollow = false }
  },
  /* X 轴缩放档位：跟随时保持右端，回看时保持窗中心 */
  onZoomTap(e) {
    const s = Number(e.currentTarget.dataset.s)
    if (ZOOM_SPANS.indexOf(s) < 0) return
    const center = this.winT0() + this.spanMs() / 2
    this.setData({
      spanSec: s,
      zoomHint: '视窗 ' + s + 's · 约 ' + Math.round(s * EFF_HZ) + ' 点/秒上限',
      followHint: this._autoFollow ? ('自动跟随最新 · 视窗 ' + s + 's') : '回看中（点「跳到最新」恢复）'
    })
    if (!this._autoFollow) this._winT0 = center - s * 1000 / 2
    this.drawChart()
  },
  /* 左右平移半个视窗：触摸手势被系统吃掉时的可靠回看入口 */
  onPanTap(e) {
    const d = Number(e.currentTarget.dataset.d) || 0
    if (!d) return
    this.freezeWindow()
    const span = this.spanMs()
    this._winT0 = this.winT0() + d * span * 0.5
    this.setData({ followHint: '回看中（点「跳到最新」恢复）' })
    this.drawChart()
  },
  onChartTouchStart(e) {
    const t = e.touches && e.touches[0]
    if (!t) return
    this._touchX = t.x !== undefined ? t.x : t.clientX
    this._touchY = t.y !== undefined ? t.y : t.clientY
    this._touchT0 = this.winT0()
  },
  onChartTouchMove(e) {
    const t = e.touches && e.touches[0]
    if (!t || this._touchX === null) return
    const x = t.x !== undefined ? t.x : t.clientX
    const y = t.y !== undefined ? t.y : t.clientY
    const dx = x - this._touchX
    const dy = y - (this._touchY === null ? y : this._touchY)
    if (Math.abs(dx) < 3 || Math.abs(dx) < Math.abs(dy)) return  // 纵向手势留给页面滚动
    this.freezeWindow()   // start 时记的 _touchT0 就是当前窗，直接作为拖动基准
    const span = this.spanMs()
    const first = this._frames.length ? this._frames[0].t : 0
    const last = this._frames.length ? this._frames[this._frames.length - 1].t : 0
    const lo = first - span * 0.1
    const hi = Math.max(lo, last - span * 0.1)
    this._winT0 = Math.max(lo, Math.min(hi, this._touchT0 - dx / this.pxPerSec() * 1000))
    if (this.data.followHint.indexOf('回看') < 0) this.setData({ followHint: '拖动回看中（点「跳到最新」恢复）' })
    // touchmove 可达 60Hz，60s 档每次 1.9 万点，节流到 20Hz；中间帧由 chartLoop 补
    const now = Date.now()
    if (now - (this._lastPanDraw || 0) >= 50) { this._lastPanDraw = now; this.drawChart() }
  },
  onChartTouchEnd() { this._touchX = null; this._touchY = null },
  onChartScroll() { /* 视窗由 spanSec / _winT0 控制，scroll-view 不再横向滚动 */ },
  jumpToLatest() {
    this._autoFollow = true
    this._winT0 = 0
    this.setData({ scrollLeft: 0, followHint: '自动跟随最新 · 视窗 ' + (this.data.spanSec || DEFAULT_SPAN) + 's' }, () => this.drawChart())
  },
  /* 视窗内「可见点」：屏幕只有 plotCols 个像素列。
     窗内点数 > 列数×2 时，逐点 lineTo 在屏幕上完全不可区分（60s 档每列约 67 点），
     却要让真机 canvas 同步执行上万次调用 → 视图层/逻辑层被占满，
     BLE 回调里的 setData 被同步阻塞（实测「处理 172/197/201ms · 渲染 1/3/5 · 滞后 0」）。
     超预算时按 1px 列保留 min/max 两点做包络：可见极值一个不丢，lineTo 降到 ≤2×列数。
     短档（1s/2s…）仍严格逐点，没有 step 抽样、没有隐藏上限。 */
  plotPoints(i0, i1, t0, PX, W, padL, padR, padT, plotH) {
    const frames = this._frames, Q = PLOT_POOL
    const plotW = Math.max(1, W - padL - padR)
    const cols = Math.max(1, Math.floor(plotW))
    const capPts = Math.max(1, Math.round((this.data.spanSec || 10) * DRAW_RATE_CAP) + 1)
    const budget = Math.min(cols * 2, capPts)
    const winPts = i1 - i0 + 1
    const xOf = (p) => padL + ((p.t - t0) / 1000) * PX
    const yOf = (f) => padT + plotH - ((f - this._yLo) / (this._yHi - this._yLo)) * plotH
    const valOf = (p) => RAW_DISPLAY ? (p.dR !== undefined ? p.dR : p.R) : p.kg
    const R = Q.res
    R.xs = Q.x; R.ys = Q.y; R.ms = Q.m
    R.winPts = winPts; R.cols = cols; R.budget = budget
    R.nCol = 0; R.envelope = false
    if (winPts <= budget) {
      /* ★ v85 直接写入预分配 TypedArray，零对象/零数组分配 */
      let n = 0
      for (let i = i0; i <= i1 && n < PLOT_CAP; i++) {
        const p = frames[i]
        Q.x[n] = xOf(p); Q.y[n] = yOf(valOf(p)); Q.m[n] = MARK_IDX[p.mark || ''] || 0
        n++
      }
      R.n = n; R.drawn = n
      return R
    }
    R.envelope = true
    const nCol = Math.max(1, Math.min(cols, Math.ceil(budget / 2)))
    R.nCol = nCol
    const bucketPx = plotW / nCol
    /* ★ v85 桶用预分配数组 + bv 有效位，替代 v84 的 {} + Object.keys().map().sort() */
    Q.bv.fill(0, 0, nCol)
    for (let i = i0; i <= i1; i++) {
      const p = frames[i], x = xOf(p)
      if (x < padL || x > W - padR) continue
      const c = Math.min(nCol - 1, Math.floor((x - padL) / bucketPx))
      const y = yOf(valOf(p)), mi = MARK_IDX[p.mark || ''] || 0
      if (!Q.bv[c]) {
        Q.bv[c] = 1; Q.bx[c] = padL + (c + 0.5) * bucketPx
        Q.bhi[c] = y; Q.blo[c] = y; Q.bm[c] = mi
      } else {
        if (y < Q.bhi[c]) Q.bhi[c] = y
        if (y > Q.blo[c]) Q.blo[c] = y
        if (mi > Q.bm[c]) Q.bm[c] = mi
      }
    }
    /* bv 天然按列号升序，直接顺序遍历，无需 keys/sort */
    let n = 0, nk = 0
    for (let c = 0; c < nCol; c++) if (Q.bv[c]) Q.bk[nk++] = c
    for (let j = 0; j < nk && n < PLOT_CAP; j++) {
      const c = Q.bk[j]
      Q.x[n] = Q.bx[c]; Q.y[n] = Q.bhi[c]; Q.m[n] = Q.bm[c]; n++
      if (Q.blo[c] - Q.bhi[c] > 0.5 && n < PLOT_CAP) {
        Q.x[n] = Q.bx[c]; Q.y[n] = Q.blo[c]; Q.m[n] = Q.bm[c]; n++
      }
    }
    R.n = n; R.drawn = n
    return R
  },

  drawChart() {
    const ctx = this._ctx
    if (!ctx) return
    const W = this._cssW, H = this._cssH
    const PX = this.pxPerSec(), G = this.gridSec()
    const padL = this.PAD_L, padR = this.PAD_R, padT = 12, padB = 30
    const plotH = H - padT - padB
    const t0 = this.winT0(), t1 = t0 + this.spanMs()
    ctx.clearRect(0, 0, W, H)
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H)

    ctx.strokeStyle = '#eef2f1'; ctx.lineWidth = 1
    ctx.fillStyle = '#9aabaa'; ctx.font = '10px sans-serif'
    // X 网格按档位选刻度；标签是「段内绝对秒」，回看时也对得上 CSV 的 seg_t
    const origin = this._frames.length ? this._frames[0].t : 0
    const g0 = Math.ceil((t0 - origin) / 1000 / G) * G
    for (let s = g0; ; s += G) {
      const x = padL + ((origin + s * 1000 - t0) / 1000) * PX
      if (x > W - padR) break
      if (x < padL) continue
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke()
      ctx.fillText((G < 1 ? s.toFixed(1) : String(Math.round(s))) + 's', x + 2, H - 8)
    }
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH / 4) * i
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - padR, y); ctx.stroke()
    }
    // 0 基线（蓝绿虚线）：负坑是否越过它一眼可见
    const y0 = padT + plotH - ((0 - this._yLo) / (this._yHi - this._yLo)) * plotH
    if (y0 >= padT && y0 <= padT + plotH) {
      ctx.strokeStyle = '#3f6f70'; ctx.setLineDash([4, 4]); ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(0, y0); ctx.lineTo(W - padR, y0); ctx.stroke()
      ctx.setLineDash([])
    }

    if (!this._frames.length) {
      /* ★ v78 腰带还没帧时，音高曲线照样画 */
      this._drawPitch(ctx, W, H, padT, plotH, t0, t1, padL, padR)
      return
    }

    /* 二分定位窗内区间 → 生成可见点序列（短档逐点 / 超预算按列包络）。
       窗内点数 = spanSec × EFF_HZ；已录帧数不影响这里的开销。 */
    const frames = this._frames
    const i0 = lowerBoundByT(frames, t0)
    // +1e-6 让右端闭区间：自动跟随时 t1 恰为最新点，不能被排除
    const i1 = Math.max(i0 - 1, lowerBoundByT(frames, t1 + 1e-6) - 1)
    if (i1 < i0) { this._plotInfo = null; return }
    const pp = this.plotPoints(i0, i1, t0, PX, W, padL, padR, padT, plotH)
    this._plotInfo = pp
    /* ★ v85 直接消费 TypedArray 池：不再建 pts 对象数组 / runs 数组 / forEach 闭包。
       按连续同色区间切 run，边切边画，行为与 v84 逐值一致。 */
    const XS = pp.xs, YS = pp.ys, MS = pp.ms, N = pp.n
    if (!N) return
    let rs = 0, rm = MS[0]
    const drawRun = (a, b, mi) => {
      const key = MARK_KEY[mi] || ''
      const color = MARK_COLOR[key] || MARK_COLOR['']
      const firstX = XS[a], lastX = XS[b]
      ctx.strokeStyle = color
      ctx.lineWidth = (mi === 3 || mi === 2) ? 2.8 : 2
      ctx.beginPath()
      if (a > 0) ctx.moveTo(XS[a - 1], YS[a - 1])
      else ctx.moveTo(firstX, YS[a])
      for (let i = a; i <= b; i++) ctx.lineTo(XS[i], YS[i])
      ctx.stroke()
      // 同色段淡填充，异常段一眼成片
      ctx.lineTo(lastX, padT + plotH)
      ctx.lineTo(a > 0 ? XS[a - 1] : firstX, padT + plotH)
      ctx.closePath()
      ctx.fillStyle = MARK_FILL[key] || MARK_FILL['']
      ctx.fill()
      // 异常段起点小圆点 + 竖线
      if (mi === 3 || mi === 2) {
        const x = firstX
        if (x >= padL && x <= W - padR) {
          ctx.fillStyle = color
          ctx.beginPath(); ctx.arc(x, padT + 5, 3.5, 0, Math.PI * 2); ctx.fill()
          ctx.strokeStyle = color; ctx.lineWidth = 1
          ctx.beginPath(); ctx.moveTo(x, padT + 9); ctx.lineTo(x, padT + plotH); ctx.stroke()
        }
      }
    }
    for (let i = 1; i <= N; i++) {
      const m = i < N ? MS[i] : 255
      if (m !== rm) { drawRun(rs, i - 1, rm); rs = i; rm = m }
    }
    /* v34：唱法判定游标竖线 —— 时间轴拉到哪一帧，腰带图上同步标出该时刻 */
    const V = this._voice
    if (V.stage === 'done' && V.frames.length && V.frames[V.cursor]) {
      const bf = V.frames[V.cursor].beltIdx
      if (bf >= 0 && bf < this._frames.length) {
        const tt = this._frames[bf].t
        if (tt >= t0 && tt <= t1) {
          const vx = padL + (tt - t0) / Math.max(t1 - t0, 1e-6) * (W - padL - padR)
          ctx.save()
          ctx.strokeStyle = '#8a6a32'; ctx.lineWidth = 1.5
          ctx.setLineDash([4, 3])
          ctx.beginPath(); ctx.moveTo(vx, padT); ctx.lineTo(vx, padT + plotH); ctx.stroke()
          ctx.restore()
        }
      }
    }
    /* ★ v88 方案②：保形平滑线（只读旁路环，不用 PLOT_POOL，免得覆盖主曲线数据） */
    this._drawSg(ctx, W, H, padT, plotH, t0, t1, padL, padR)
    /* ★ v78 音高曲线叠在最上层，右轴独立，不覆盖腰带染色 */
    this._drawPitch(ctx, W, H, padT, plotH, t0, t1, padL, padR)
  },

  _drawSg(ctx, W, H, padT, plotH, t0, t1, padL, padR) {
    const R = SG_RING, N = R.n
    if (N < 2) return
    const i0 = sgLower(t0), i1 = Math.max(i0 - 1, sgLower(t1 + 1e-6) - 1)
    if (i1 < i0) return
    const cols = Math.max(1, Math.min(SG_POOL.x.length, Math.floor(W - padL - padR)))
    const visW = W - padL - padR
    const bucketPx = visW / cols
    const span = Math.max(1e-9, this._yHi - this._yLo)
    /* 独立小池，一次分配全程复用；每像素列只留一个点，O(窗) 扫描 */
    const X = SG_POOL.x, Y = SG_POOL.y, seen = SG_POOL.seen
    seen.fill(0, 0, cols)
    for (let k = i0; k <= i1; k++) {
      const p = sgPhys(k), x = padL + ((R.t[p] - t0) / 1000) * this.pxPerSec()
      if (x < padL || x > W - padR) continue
      const c = Math.min(cols - 1, Math.floor((x - padL) / bucketPx))
      seen[c] = 1
      X[c] = x
      Y[c] = padT + plotH - ((R.sm[p] - this._yLo) / span) * plotH
    }
    ctx.strokeStyle = 'rgba(90,125,158,0.75)'
    ctx.lineWidth = 1.4
    ctx.beginPath()
    let started = false
    for (let c = 0; c < cols; c++) {
      if (!seen[c]) continue
      if (!started) { ctx.moveTo(X[c], Y[c]); started = true }
      else ctx.lineTo(X[c], Y[c])
    }
    if (started) ctx.stroke()
  },

  /* ★ v83 独立 DSP 时钟工厂：集中定义便于注入/停用，不散落在业务方法里 */
  _pitchTimerSet: null, _pitchTimerClear: null,
  /* ═══════════════════ v78 即时音高曲线 · 页面侧 ═══════════════════ */
  /* ★ v83 参照实时调音器「三角色分离」：采集回调 / DSP 时钟 / UI 轮询互不阻塞。
     小程序逻辑层没有真线程，但独立 setInterval 让事件循环分片：
     每次 tick 只跑 1 个窗口（<1ms），不再和 drawChart、syncYAxis、setData、
     previewMarks 串成一个 30ms+ 的长回调 —— 这是「还是会卡」的根因。
     _pitchTimerSet/_pitchTimerClear 可注入，便于离线复现与代次守卫。 */
  _pitchClockStart() {
    this._pitchClockStop()
    const P = this._pitch, gen = P.gen
    const tick = () => {
      if (!this._pitch || this._pitch.gen !== gen || !this._pitch.on) return
      try { this._pitchPump() } catch (e) {}
    }
    if (this._pitchTimerSet) this._pitch.pumpTimer = this._pitchTimerSet(tick, PITCH_CFG.pumpMs)
  },
  _pitchClockStop() {
    const P = this._pitch
    if (P && P.pumpTimer != null && this._pitchTimerClear) this._pitchTimerClear(P.pumpTimer)
    if (P) P.pumpTimer = null
  },
  _pitchStart() {
    const P = this._pitch
    if (P.on) return
    /* 全局唯一 RecorderManager：其它链路占用时不抢话筒，诚实给提示 */
    if (this._vp.stage === 'rec' || this._vp.stage === 'cal' ||
        this._voice.stage === 'cal' || this._voice.stage === 'sing') {
      this.setData({ pitchHint: '音高曲线未开：其它录音链路正在占用话筒' })
      return
    }
    const gen = ++P.gen
    this._ensureRecordAuth(() => {
      if (gen !== P.gen) return          /* ★ 授权异步回来时已被停掉/重置 */
      P.on = true; P.pts = []; P.frame = null
      P.ring = new Float32Array(PITCH_CFG.win + PITCH_CFG.ringExtraHops * PITCH_CFG.hop)
      P.ringN = 0; P.carry = new Float32Array(PITCH_TAPS.length - 1)
      P.tail = new Int16Array(0)
      P.inN = 0; P.decN = 0; P.evalN = 0; P.ringN = 0
      P.bucket = []; P.last = null; P.dirty = true
      P.hpX = 0; P.hpY = 0
      P.holdF0 = 0; P.holdT = 0; P.holdN = 0
      P.med = []; P.ema = 0; P.jumpN = 0
      P.recGen = gen; P.restartAt = 0; P.restarts = 0
      /* 同启近似：起点取启动瞬间的腰带时间轴，之后按累计样本数推进。
         帧回调不严格等间隔，绝不按回调次数估时间。 */
      P.t0 = this._frames.length ? this._frames[this._frames.length - 1].t : 0
      try { this._ensureRecorder().start(this._pitchRecOpts()) }
      catch (e) { this._pitchStop(); return }
      if (this._pitch) { this._pitch.labelCache = null }
    this.setData({ pitchOn: true, pitchNowText: '🎵 等待声音…', pitchLabelLast: '',
        pitchAlignText: '同启近似（未做脉冲校准）', pitchHint: '', pitchNeedAuth: false,
        pitchFrozen: false, pitchFrozenText: '', pitchFrozenHint: '' })
      /* ★ v83 DSP 独立时钟：与 10Hz 图表/绘制循环彻底分开 */
      this._pitchClockStart()
    })
  },
  _pitchStop() {
    const P = this._pitch
    if (!P) return
    P.gen = (P.gen || 0) + 1            /* ★ 作废所有在途授权/帧回调 */
    /* ★ v83 时钟也接同一代次守卫，停掉后绝不再跑 pump */
    this._pitchClockStop()
    if (P.on) { P.on = false; try { this._ensureRecorder().stop() } catch (e) {} }
    P.pts = []; P.bucket = []; P.last = null; P.dirty = true
    P.holdF0 = 0; P.holdT = 0; P.holdN = 0
    P.med = []; P.ema = 0; P.jumpN = 0; P.hpX = 0; P.hpY = 0
    P.pauseHadPitch = false
    if (this._pitch) { this._pitch.labelCache = null }
    this.setData({ pitchOn: false, pitchNowText: '', pitchAlignText: '', pitchHint: '', pitchLabelLast: '',
      pitchNeedAuth: false, pitchFrozen: false, pitchFrozenText: '', pitchFrozenHint: '' },
      () => this.drawChart())
  },
  /* ══════════════════ PITCH_FREEZE_BEGIN (v90) ══════════════════
     ★ 停止记录 / 结束本关：只停话筒与 DSP 时钟，保留已采轨迹供回看。
       与 _pitchStop 的区别：_pitchStop 用于「关闭音高」/切唱法链路/重置，是彻底清场，
       避免 pts 串到下一句；_pitchFreeze 只在腰带时间轴不变的同一段内冻结。
     ★ P.pts 与 labelCache 原样保留 → _drawPitch 靠 pitchFrozen 继续画右轴、曲线与音名标注；
       跳到最新 / ◀▶ / 切 X 轴档位都还能重绘。真要重录点「开启音高」，_pitchStart 会清空。 */
  _pitchFreeze(kind) {
    const P = this._pitch
    if (!P) return
    if (!P.on && !this.data.pitchFrozen) return   /* 本来就没开，别造空冻结态 */
    const pause = kind === 'pause'
    P.gen = (P.gen || 0) + 1                      /* 作废在途授权 / 帧回调 */
    this._pitchClockStop()                         /* 停独立 20Hz DSP 时钟 */
    if (P.on) { P.on = false; try { this._ensureRecorder().stop() } catch (e) {} }
    /* 只清运行态，轨迹与标注缓存一律保留 */
    P.bucket = []; P.last = null
    P.holdF0 = 0; P.holdT = 0; P.holdN = 0
    P.med = []; P.ema = 0; P.jumpN = 0
    const n = P.pts.length
    this.setData({
      pitchOn: false, pitchNowText: '', pitchAlignText: '', pitchHint: '', pitchNeedAuth: false,
      pitchFrozen: n > 0,
      pitchFrozenText: n > 0 ? ('🎵 音高曲线已' + (pause ? '暂停' : '冻结') + '（' + n + ' 点，可回看）') : '',
      pitchFrozenHint: n > 0
        ? (pause ? '已暂停 · 点「继续记录」恢复音高' : '本段已结束 · 曲线保留，清空本段后再录')
        : ''
      /* pitchLabelLast 不清：音名标注继续显示在冻结曲线上 */
    }, () => this.drawChart())
  },
  /* ══════════════════ PITCH_RESUME_BEGIN (v91) ══════════════════
     ★ 「继续记录」用：暂停后接着原轨迹继续采，不清 P.pts / labelCache。
       腰带侧 _pauseSkipT 已把暂停段从入库时间轴扣掉，这里把音高时间锚
       重设到「最后一个音高点 + 一个正常点距」，两段曲线在图上自然接上。
       话筒与 DSP 时钟重新起，代次守卫同样生效。 */
  _pitchResume() {
    const P = this._pitch, C = PITCH_CFG
    if (!P) return
    if (this._vp.stage === 'rec' || this._vp.stage === 'cal' ||
        this._voice.stage === 'cal' || this._voice.stage === 'sing') return
    const lastT = P.pts.length ? P.pts[P.pts.length - 1].t
      : (this._frames.length ? this._frames[this._frames.length - 1].t : 0)
    const stepMs = 1000 * C.outEvery * C.hop / C.sr
    const gen = ++P.gen
    this._ensureRecordAuth(() => {
      if (gen !== P.gen) return
      P.on = true
      P.ring = new Float32Array(C.win + C.ringExtraHops * C.hop)
      P.ringN = 0; P.carry = new Float32Array(PITCH_TAPS.length - 1)
      P.tail = new Int16Array(0)
      P.inN = 0; P.decN = 0; P.evalN = 0
      P.bucket = []; P.last = null; P.dirty = true
      P.hpX = 0; P.hpY = 0
      P.holdF0 = 0; P.holdT = 0; P.holdN = 0
      P.med = []; P.ema = 0; P.jumpN = 0
      P.recGen = gen; P.restarts = 0; P.restartAt = 0; P.pauseHadPitch = false
      /* 首点 t = P.t0 + (win - win/2)×1/sr，故反推 t0 让首点恰好落在 lastT+200ms */
      P.t0 = lastT + stepMs - (C.win - C.win / 2) * (1000 / C.sr)
      try { this._ensureRecorder().start(this._pitchRecOpts()) }
      catch (e) { this._pitchFreeze('pause'); return }
      this.setData({ pitchOn: true, pitchNowText: '🎵 等待声音…',
        pitchAlignText: '同启近似（未做脉冲校准）', pitchHint: '', pitchNeedAuth: false,
        pitchFrozen: false, pitchFrozenText: '', pitchFrozenHint: '' })
      this._pitchClockStart()
    })
  },
  /* PITCH_RESUME_END (v91) */

  /* PITCH_FREEZE_END (v90) */

  /* ★ v79 关闭后常驻「开启音高」按钮，随时可重开，不必重选模式卡片 */
  onPitchStart() {
    if (this._pitch.on) return
    if (this.data.paused || this.data.segEnded) {
      wx.showToast({ title: this.data.paused ? '已暂停 · 点「继续记录」恢复音高' : '本段已结束，请先清空本段', icon: 'none', duration: 2500 }); return
    }
    this._pitchStart()
    if (!this._pitch.on) wx.showToast({ title: '正在开启话筒…', icon: 'none' })
  },
  onPitchStop() { this._pitchStop(); wx.showToast({ title: '音高曲线已关闭，可再点「开启音高」', icon: 'none' }) },
  onPitchOpenSetting() { this.onOpenRecordSetting() },
  _pitchFeed(buf) {
    /* ★ v79 帧回调只做「降采样 + 写环形缓冲」，零 O(N²) 计算。
       YIN 移到独立 20Hz DSP 时钟，不阻塞 BLE 158.3 点/秒的回调与 10Hz 绘制。 */
    const P = this._pitch, C = PITCH_CFG
    if (!P.on) return
    let i16
    try { i16 = new Int16Array(buf) } catch (e) { return }
    const n = i16.length
    if (!n) return
    const r = pitchDownChunk(i16, P.carry, P.tail)
    P.carry = r.carry; P.tail = r.tail
    P.inN += n
    /* ★ v83 连续状态一阶高通（fc≈25Hz）：手持轰鸣/空调低频会造出 CMND 假谷，
       滤波状态跨帧连续，避免每次起窗的阶跃瞬态。零分配，1 乘加/样本。 */
    let hx = P.hpX || 0, hy = P.hpY || 0
    const RN = P.ring.length, a = C.hpA
    for (let k = 0; k < r.out.length; k++) {
      const x = r.out[k]
      const y = a * (hy + x - hx)
      hx = x; hy = y
      P.ring[P.ringN % RN] = y
      P.ringN++
    }
    P.hpX = hx; P.hpY = hy
    P.dirty = true
  },
  /* ★ v83 输出一个汇总点，叠加行业通用后置稳定层：
     中值窗去孤立八度 → 大跳 snap（真换音不糊）→ EMA 平滑 → 置信保持。 */
  _pitchEmit(t, f0, clarity) {
    const P = this._pitch, C = PITCH_CFG
    let semi
    if (f0 > 0) {
      const raw = pitchSemi(f0)
      /* 大跳检测：连续 2 次偏离 >5 半音就清历史直接 snap，避免滑音被 EMA 拖慢 */
      if (P.ema > 0 && Math.abs(raw - P.ema) > C.snapSemi) {
        P.jumpN++
        if (P.jumpN >= C.snapNeed) { P.med = []; P.ema = 0; P.jumpN = 0 }
      } else P.jumpN = 0
      /* ★ v85 中值窗固定 5 项，用预分配 scratch 排序，零 slice/sort 分配 */
      P.med.push(raw)
      if (P.med.length > C.medWin) P.med.shift()
      const ms = P.medScratch || (P.medScratch = new Float64Array(C.medWin))
      const mn = P.med.length
      for (let q = 0; q < mn; q++) ms[q] = P.med[q]
      for (let q = 1; q < mn; q++) { const v = ms[q]; let z = q - 1
        while (z >= 0 && ms[z] > v) { ms[z + 1] = ms[z]; z-- } ms[z + 1] = v }
      const mid = ms[Math.floor(mn / 2)]
      P.ema = P.ema > 0 ? C.emaAlpha * mid + (1 - C.emaAlpha) * P.ema : mid
      semi = P.ema
      P.holdF0 = Math.pow(2, (semi - 69) / 12) * 440
      P.holdT = t; P.holdN = 0
      P.pts.push({ t: t, f0: P.holdF0, semi: semi, clarity: clarity })
      P.last = { f0: P.holdF0, clarity: clarity }
    } else {
      /* ★ 置信保持：单窗/单票拒判不立刻断线，保持上一可信音高；
         超过 holdMs（600ms）才真正写断点。对应 tuner-core 的
         "hold last confident value when unsure" 与 300ms 静音超时。 */
      P.holdN++
      if (P.holdF0 > 0 && t - P.holdT <= C.holdMs && P.holdN <= 3) {
        P.pts.push({ t: t, f0: P.holdF0, semi: pitchSemi(P.holdF0), clarity: 0, held: 1 })
      } else {
        P.pts.push({ t: t, f0: 0, semi: 0, clarity: 0 })
        P.holdF0 = 0; P.med = []; P.ema = 0; P.jumpN = 0; P.last = null
      }
    }
    P.dirty = true
    if (P.pts.length > C.maxPts) P.pts.splice(0, P.pts.length - C.maxPts)
  },
  _pitchPump() {
    const P = this._pitch, C = PITCH_CFG
    if (!P.on || !P.ring || P.ringN < C.win) return
    const RN = P.ring.length, cap = RN - C.win
    const end = P.ringN - (P.ringN - C.win) % C.hop
    const base = P.evalN || C.win
    const lag = end - base
    /* ★ v83 coalesce：落后超过单 tick 预算就丢旧窗口、只算最新，
       绝不追赶累积延迟（行业铁律 drops overlapping windows while busy）。
       但丢掉的那段时间用「置信保持点」按 200ms 点距补画平线，
       不写 f0=0 假断点 —— 兼顾「延迟不累积」与「一卡线就中断」两个诉求。 */
    if (lag > C.maxPerTick * C.hop) {
      const stepMs = 1000 * C.outEvery * C.hop / C.sr
      const lastT = P.pts.length ? P.pts[P.pts.length - 1].t : P.t0
      /* 超 ring 回看能力（真·切后台 >2s）时只保留最后 1 窗，其余按 keep 保留 */
      const keep = lag > cap ? C.hop : C.maxPerTick * C.hop
      /* ★ 填补点数只按「真正被丢弃的窗口」算，保留窗口随后照常汇总，
         否则填补 + 汇总重复计数，节流档输出密度会虚高到 6~7 点/秒。 */
      const dropped = (end - keep) - base
      const nFill = Math.min(C.maxFill, Math.max(0, Math.floor(dropped / (C.outEvery * C.hop))))
      for (let i = 1; i <= nFill; i++) {
        const t = lastT + i * stepMs
        if (P.holdF0 > 0) P.pts.push({ t: t, f0: P.holdF0, semi: pitchSemi(P.holdF0), clarity: 0, held: 1 })
        else P.pts.push({ t: t, f0: 0, semi: 0, clarity: 0 })
      }
      /* ★ 填补绝不推进 holdT（那会把卡顿补画伪装成新检测、让真静音无限续命）；
         只把 holdN 置 1，恢复后首个有效票会重置，真静音则按 600ms 超时断开。 */
      if (P.holdF0 > 0) P.holdN = 1
      if (P.pts.length > C.maxPts) P.pts.splice(0, P.pts.length - C.maxPts)
      P.dirty = true
      P.evalN = end - keep
      P.bucket = []
    }
    /* ★ v83 每 tick 最多 4 窗（独立 50ms 时钟稳态只 1 窗），单次 <1ms；
       不再用 Date.now 预算，因为已与绘制彻底解耦。 */
    let budget = C.maxPerTick, first = P.evalN === 0
    while (budget-- > 0) {
      const next = first ? C.win : P.evalN + C.hop
      first = false
      if (next > end || next > P.ringN) break
      if (P.ringN - next > cap) { P.evalN = next; continue }
      const fr = P.frame || (P.frame = new Float32Array(C.win))
      const s0 = next - C.win
      for (let i = 0; i < C.win; i++) fr[i] = P.ring[(s0 + i) % RN]
      const y = pitchYin(fr)
      const t = P.t0 + (next - C.win / 2) * (1000 / C.sr)
      P.bucket.push(y ? { t: t, f0: y.f0, clarity: y.clarity } : { t: t, f0: 0, clarity: 0 })
      if (y) P.last = y
      P.evalN = next
      if (P.bucket.length >= C.outEvery) {
        /* ★ v85 4 票固定长度，冒泡取中位，零 filter/sort 临时数组 */
        const B = P.bucket, BN = B.length
        const vs = P.voteScratch || (P.voteScratch = new Float64Array(C.outEvery))
        const cs = P.clrScratch || (P.clrScratch = new Float64Array(C.outEvery))
        let ng = 0
        for (let q = 0; q < BN; q++) if (B[q].f0 > 0) { vs[ng] = B[q].f0; cs[ng] = B[q].clarity; ng++ }
        for (let q = 1; q < ng; q++) { const v = vs[q], c = cs[q]; let z = q - 1
          while (z >= 0 && vs[z] > v) { vs[z + 1] = vs[z]; cs[z + 1] = cs[z]; z-- }
          vs[z + 1] = v; cs[z + 1] = c }
        const tMid = B[Math.floor(BN / 2)].t
        if (ng >= Math.ceil(C.outEvery / 2)) {
          const k = Math.floor(ng / 2)
          this._pitchEmit(tMid, vs[k], cs[k])
        } else {
          this._pitchEmit(tMid, 0, 0)
        }
        P.bucket = []
      }
    }
  },
  _pitchUi() {
    const P = this._pitch
    if (!P.on) return
    const y = P.last
    let txt = '🎵 无稳定音高（静音／伴奏／复音）'
    if (y) {
      const n = pitchNote(y.f0)
      /* ★ v84 自检修复：置信保持期间仍显示旧的「清晰度 1.00」，
         会让人误判为还在实时检测（界面像卡住）。保持态明确标注，
         且不再展示过期清晰度。 */
      const held = P.holdN > 0 && P.holdF0 > 0
      txt = '🎵 ' + n.name + ' ' + y.f0.toFixed(1) + 'Hz ' +
        (n.cents >= 0 ? '+' : '') + n.cents + '¢ · ' +
        (held ? '保持' : '清晰度 ' + y.clarity.toFixed(2))
    }
    if (txt !== this.data.pitchNowText) this.setData({ pitchNowText: txt })
  },
  _drawPitch(ctx, W, H, padT, plotH, t0, t1, padL, padR) {
    const P = this._pitch
    /* ★ v90：冻结态（pitchFrozen）虽已关话筒，轨迹仍要画出来 */
    if (!P || (!P.on && !this.data.pitchFrozen) || !P.pts.length) return
    const C = PITCH_CFG, x0 = padL, x1 = W - padR
    ctx.save()
    /* 右轴：半音刻度 + 音名网格（C2~C6），与左轴 kg 完全独立 */
    ctx.setLineDash([2, 4]); ctx.lineWidth = 1; ctx.strokeStyle = '#ede7f6'
    ctx.fillStyle = '#9b8bb5'; ctx.font = '9px sans-serif'
    /* ★ v85 音名与半音刻度一次预算，绘制循环里零 Math.pow / Math.log */
    for (let k = 0; k < PITCH_GRID.length; k++) {
      const g = PITCH_GRID[k]
      const y = padT + (C.semiHi - g.semi) / (C.semiHi - C.semiLo) * plotH
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke()
      ctx.fillText(g.name, x1 - 24, y - 2)
    }
    ctx.setLineDash([])
    /* ★ v79 轨迹：二分只取窗内点 + 按像素列抽稀，绘制点数硬上限 400。
       f0=0（无周期）与超 gapMs 的间隔一律断开，不硬连。 */
    const pts = P.pts, C2 = C
    const i0 = lowerBoundByT(pts, t0)
    const i1 = Math.max(i0 - 1, lowerBoundByT(pts, t1 + 1e-6) - 1)
    if (i1 < i0) { ctx.restore(); return }
    const span = Math.max(t1 - t0, 1e-6), xw = x1 - x0
    ctx.strokeStyle = C.color; ctx.lineWidth = 2; ctx.beginPath()
    let pen = false, prevT = 0, prevX = -1e9, drawn = 0
    for (let i = i0; i <= i1 && drawn < C.maxDrawPts; i++) {
      const p = pts[i]
      const x = x0 + (p.t - t0) / span * xw
      if (x - prevX < C.minPxPerPt && p.f0) continue   /* 同一像素列只留一点 */
      if (!p.f0) { pen = false; prevX = x; continue }
      const y = padT + (C2.semiHi - p.semi) / (C2.semiHi - C2.semiLo) * plotH
      if (y < padT - 4 || y > padT + plotH + 4) { pen = false; prevX = x; continue }
      if (!pen || p.t - prevT > C.gapMs) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
      pen = true; prevT = p.t; prevX = x; drawn++
    }
    ctx.stroke()
    /* ★ v89 音名标注叠在最上层（曲线画完之后） */
    this._drawPitchLabels(ctx, W, padT, plotH, t0, t1, padL, padR)
    ctx.restore()
  },

  /* ★ v89：只读 P.pts 生成标注事件并绘制。缓存键含首末时间戳，
     pts 被 splice 裁剪也不会误用旧缓存；10Hz 下仅在点序列变化时重算一次。 */
  _drawPitchLabels(ctx, W, padT, plotH, t0, t1, padL, padR) {
    if (!this.data.pitchLabelOn) return
    const P = this._pitch, pts = P && P.pts
    if (!pts || !pts.length) return
    const key = pts.length + ':' + pts[0].t + ':' + pts[pts.length - 1].t
    let cache = P.labelCache
    if (!cache || cache.key !== key) {
      cache = { key: key, items: pitchLabelsOf(pts, { jump: true, timed: true }) }
      P.labelCache = cache
      const last = cache.items.length ? cache.items[cache.items.length - 1] : null
      const txt = last ? ('最近标注 ' + last.name + ' · ' + (last.t / 1000).toFixed(1) + 's') : ''
      if (txt !== this.data.pitchLabelLast) this.setData({ pitchLabelLast: txt })
    }
    const C = PITCH_CFG, LC = PITCH_LABEL_CFG
    const x0 = padL, x1 = W - padR, span = Math.max(t1 - t0, 1e-6), xw = x1 - x0
    ctx.font = '9px sans-serif'; ctx.textAlign = 'center'
    let lastX = -1e9
    for (let k = 0; k < cache.items.length; k++) {
      const it = cache.items[k]
      if (it.t < t0 || it.t > t1) continue
      const px = x0 + (it.t - t0) / span * xw
      if (px - lastX < LC.minPx) continue
      const y = padT + (C.semiHi - it.semi) / (C.semiHi - C.semiLo) * plotH
      if (y < padT - 2 || y > padT + plotH + 2) continue
      const bw = 14 + it.text.length * 6, bh = LC.boxH
      const bx = Math.max(x0 + bw / 2 + 1, Math.min(px, x1 - bw / 2 - 26))
      const by = y - bh - 9 < padT ? y + 9 : y - bh - 9
      ctx.strokeStyle = 'rgba(138,106,178,0.55)'; ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(px, y); ctx.lineTo(bx, by + bh); ctx.stroke()
      ctx.fillStyle = '#8a6ab2'
      ctx.beginPath(); ctx.arc(px, y, 2, 0, Math.PI * 2); ctx.fill()
      ctx.fillStyle = 'rgba(255,255,255,0.92)'
      ctx.fillRect(bx - bw / 2, by, bw, bh)
      ctx.strokeStyle = '#b9a5d4'; ctx.lineWidth = 0.8
      ctx.strokeRect(bx - bw / 2, by, bw, bh)
      ctx.fillStyle = '#5d4684'
      ctx.fillText(it.text, bx, by + bh - 3)
      lastX = px
    }
    ctx.textAlign = 'left'
  },

  /* ★ v89：标注开关（独立于音高开关，关闭后曲线与读数完全不变） */
  onPitchLabelToggle() {
    const on = !this.data.pitchLabelOn
    if (this._pitch && this._pitch.labelCache) this._pitch.labelCache = null
    this.setData({ pitchLabelOn: on, pitchLabelLast: on ? this.data.pitchLabelLast : '' },
      () => this.drawChart())
  },
  /* ★ v85 静止期跳过重绘：无新 BLE 帧、无新音高点、跨度/游标/Y 轴未变时，
     直接省掉整次 drawChart（10Hz 下静默期可省 100% 绘制 CPU）。
     只做 O(1) 比较，不引入新缓存结构。 */
  _chartDirty() {
    const st = this._chartState || (this._chartState = {})
    const P = this._pitch
    const V = this._voice
    const cur = {
      n: this._frames.length,
      p: P && P.pts ? P.pts.length : 0,
      /* ★ v92：maxPts 裁剪后长度恒定，必须再加末点时间戳才能继续判脏重绘 */
      pLastT: P && P.pts && P.pts.length ? P.pts[P.pts.length - 1].t : 0,
      span: this.data.spanSec || 0,
      yLo: this._yLo, yHi: this._yHi,
      cursor: V && V.stage === 'done' ? V.cursor : -1,
      follow: this._autoFollow === false ? 0 : 1
    }
    let dirty = false
    for (const k in cur) if (st[k] !== cur[k]) { st[k] = cur[k]; dirty = true }
    return dirty
  },
  startChartLoop() {
    if (this._chartTimer) clearInterval(this._chartTimer)
    this._previewTick = 0
    this._chartTimer = setInterval(() => {
      /* 画布宽度固定为视窗宽，视窗起点由 winT0() 在 drawChart 内按最新帧实时算，
         不再每 tick setData 改 canvasW / scrollLeft，少一次跨线程往返。 */
      /* kg 模式每 tick 刷 Y 轴：峰值变化时上限要跟着扩展。
         syncYAxis 只做 O(1) 增量取峰 + _lastYTxt 去重，每 tick 调没有额外开销。 */
      this.syncYAxis()
      /* ★ v83 YIN 已移到独立 20Hz DSP 时钟，图表循环只剩 O(1) 读快照，
         与绘制同频但不再互相阻塞；这是解耦后不再卡的关键。 */
      this._pitchUi()                       /* ★ v78 音名/音分读数（文字变了才 setData） */
      if (this._pitch && this._pitch.dirty) this._pitch.dirty = false
      /* 绘制有硬预算：上次超过 DRAW_BUDGET_MS 就跳过下一 tick 的 drawChart，
         把逻辑层/视图层让给 BLE 回调。状态栏与预警照常跑，不受影响。 */
      if (this._drawSkip > 0) this._drawSkip--
      else if (this._chartDirty()) {
        const tD = Date.now()
        this.drawChart()
        const ms = Date.now() - tD
        this.diagPush(this._diag.draw, ms)
        if (ms > DRAW_BUDGET_MS) this._drawSkip = 1
      }
      if (this.data.recording) {
        this._previewTick++
        // 状态栏 5Hz 即可：避免 10Hz setData 与读数 20Hz 叠在一起压视图层
        if (this._previewTick % 2 === 0) {
          const sec = Math.floor((Date.now() - this._recStartWall) / 1000)
          this.setData({ recSec: String(sec), frameCount: this._frames.length })
        }
        // 100ms × 15 = 1.5s，对「已完成的周期」做一次轻量判定，只把有问题的段标橙/红
        if (this._previewTick % 15 === 0) this.previewMarks()
      }
    }, CHART_MS)
  },
  stopChartLoop() { if (this._chartTimer) { clearInterval(this._chartTimer); this._chartTimer = null } },

  /* 实时预警：阈值已实测定标，pass 段不染绿（避免忽绿忽红闪烁），
     只把 bad / warn 标出来；点「结束本关并判定」后才有完整的绿/橙/红。 */
  previewMarks() {
    if (!this.data.judgeOn || !this.data.recording || this._frames.length < 60) return
    /* 单次动作（缓吸缓呼/急吸缓呼/缓吸急呼）：一次呼吸 20~50 秒，10 秒窗装不下，
       滑窗重判会把同一帧判出不同颜色（实测翻转 32~89%）。录制期不反复重判，关末一次性定色。 */
    if (ONE_SHOT[this.data.modeKey]) {
      this.previewOneShot()
      return
    }
    /* 多周期（急吸急呼）：最近 10 秒观察，只确认其中较早的 5 秒，且颜色只升不降。 */
    const off = Math.max(0, this._frames.length - PREVIEW_WIN)
    const slice = this._frames.slice(off)
    const a = analyze(slice, this.data.modeKey, this._ampRef, TH, this.data.freqHz)
    if (!a.frameMarks || a.frameMarks.length !== slice.length) return
    const confirmEnd = this._frames.length - CONFIRM_LAG
    const from = Math.max(off, this._confirmUntil || off)
    /* v31：放松段独立检测，活动参考取本遍已观测最大值（重置后从 0 重新长） */
    if (this._idleB0 === null || this._idleB0 === undefined) {
      const h = this._frames.slice(0, Math.max(10, Math.round(this._frames.length * 0.03))).map(p => p.kg).sort((a, b) => a - b)
      this._idleB0 = h[Math.floor(h.length / 2)] || 0
    }
    const id = idleWindowMarks(slice, TH, EFF_HZ, this._idleActRef || 0, this._idleHadAct, off, this._idleB0)
    if (id.maxActKg > (this._idleActRef || 0)) this._idleActRef = id.maxActKg
    if (id.sawAct) this._idleHadAct = true
    /* idle 独立作用于整个观察窗（理由同上：1s 块与确认指针不对齐） */
    for (let i = 0; i < slice.length; i++) {
      const f = this._frames[off + i]
      if (!f) continue
      const ic = id.marks[i]
      if (ic && rankMark(ic) > rankMark(f.mark)) { f.mark = ic; f.markWhy = id.whys[i] || '' }
    }
    for (let i = from - off; i < confirmEnd - off && i < a.frameMarks.length; i++) {
      const f = this._frames[off + i]
      if (!f) continue
      const c = (a.frameMarks[i] === 'bad' || a.frameMarks[i] === 'warn') ? a.frameMarks[i] : ''
      if (rankMark(c) > rankMark(f.mark)) { f.mark = c; f.markWhy = a.frameWhy[i] || '' }
    }
    if (confirmEnd > from) this._confirmUntil = confirmEnd
    const n = a.segList.filter(s => s.color === 'bad').length
    const hint = id.idleN
      ? ('⚠ 已放松 / 没在做动作（最近 ' + id.idleSec.toFixed(0) + ' 秒已标红）· 重新做动作即恢复')
      : a.cycles.length
      ? ('最近 ' + a.cycles.length + ' 个周期 · 已确认 ' + Math.max(0, this._confirmUntil - off) + ' 帧' +
         (n ? ' · ' + n + ' 段已标红，看看哪里不对' : ' · 暂未发现明显问题'))
      : '正在找呼吸周期…'
    if (hint !== this.data.previewHint) this.setData({ previewHint: hint })
  },
  /* ★ v30 单周期录制期：与关末完全同一套「2 秒观察 / 1 秒确认」滑窗分级。
     每 1.5 秒只处理最近 PREVIEW_WIN 帧里的新增确认区间（O(窗)），
     用 rankMark 只升不降写回 —— 边录边出绿/橙/红，不会忽绿忽橙闪烁。
     关末 finishTrial 仍走 analyze 的全量滑窗，把最后一秒补齐。 */
  previewOneShot() {
    const fr = this._frames
    if (fr.length < 60) return
    const off = Math.max(0, fr.length - PREVIEW_WIN)
    const win = fr.slice(off)
    if (this._idleB0 === null || this._idleB0 === undefined) {
      const h = fr.slice(0, Math.max(10, Math.round(fr.length * 0.03))).map(p => p.kg).sort((a, b) => a - b)
      this._idleB0 = h[Math.floor(h.length / 2)] || 0
    }
    const sl = slideOneShotMarks(win, this.data.modeKey, TH, 0, EFF_HZ, off)
    /* v31：放松段独立检测；活动参考取本遍已观测最大值，动作滑出 10s 窗也不失真 */
    const id = idleWindowMarks(win, TH, EFF_HZ, this._idleActRef || 0, this._idleHadAct, off, this._idleB0)
    if (id.maxActKg > (this._idleActRef || 0)) this._idleActRef = id.maxActKg
    if (id.sawAct) this._idleHadAct = true
    if (!sl.winN && !id.maxActKg) return
    const at = Math.max(off, this._confirmUntil || off)
    let nBad = 0, nWarn = 0, nIdle = 0
    for (let j = 0; j < win.length; j++) {
      const f = fr[off + j]
      if (!f) continue
      /* 趋势分级只写新增确认区（沿用只升不降）；
         idle 独立作用于整个观察窗 —— 它的 1s 块与 _confirmUntil 不对齐
         （BLE 每帧 19 点，确认指针不是 160 的整数倍），限制在新增区会整块漏标。
         只升不降写回已确认区无害，正好实现「放松段持续标红，直到重新做动作」。 */
      if (off + j >= at) {
        const c = sl.marks[j]
        if (rankMark(c) > rankMark(f.mark)) {
          f.mark = c; f.markWhy = sl.whys[j] || ''
          if (c === 'bad') nBad++; else if (c === 'warn') nWarn++
        }
      }
      const ic = id.marks[j]
      if (ic && rankMark(ic) > rankMark(f.mark)) {
        f.mark = ic; f.markWhy = id.whys[j] || ''
        if (ic === 'bad') { nBad++; nIdle++ }
      }
    }
    this._confirmUntil = fr.length
    const h = ('2秒观察 / 1秒确认 · ' + sl.winN + ' 窗（' + sl.badN + ' 红 / ' + sl.warnN + ' 橙）' +
      (nBad || nWarn ? ' · 新增 ' + nWarn + ' 橙 / ' + nBad + ' 红' : '') +
      (nIdle ? ' · ⚠ 已放松 / 没在做动作（' + nIdle + ' 帧标红，重新做动作即恢复）' :
       sl.badN ? ' · ⚠ 局部趋势明显破坏' : sl.warnN ? ' · 局部趋势待改进' : ' · 趋势连续') +
      ' · 点「结束并出结果」看完整结论')
    if (h !== this.data.previewHint) this.setData({ previewHint: h })
  },

  syncYAxis() {
    if (RAW_DISPLAY) {
      // counts 量程：按最近数据的 ΔR 自适应，至少 ±500，含 0 基线
      const src = this._frames.length ? this._frames.slice(-PREVIEW_WIN) : []
      let lo = 0, hi = 0
      src.forEach(p => { const v = p.dR !== undefined ? p.dR : 0; if (v < lo) lo = v; if (v > hi) hi = v })
      const span = Math.max(500, (hi - lo) * 1.25)
      this._yHi = Math.max(span * 0.6, hi + span * 0.15, 500)
      this._yLo = Math.min(-span * 0.6, lo - span * 0.15, -500)
      const hiTxt = axisLab(this._yHi), loTxt = axisLab(this._yLo)
      const key = hiTxt + '|R|' + loTxt
      if (key !== this._lastYTxt) { this._lastYTxt = key; this.setData({ yHi: hiTxt, yUnit: 'R', yLo: loTxt }) }
      return
    }
    /* Y 轴：下限固定 -1，上限取本段已观测最大值（留 15% 余量、至少 1kg）。
       _peak 由 ingestPoint 增量维护，O(1)，不扫描 _frames；正向峰值不会被削平，
       0 基线虚线始终可见。量程只向上扩展，避免录制中上下缩放晃眼。 */
    const pk = isFinite(this._peak) && this._peak > 0 ? this._peak : 0
    this._yHi = Math.max(1, Math.ceil(pk * 1.15))
    this._yLo = -1.0
    const hiTxt = this._yHi.toFixed(1)
    const loTxt = this._yLo.toFixed(1)
    const key = hiTxt + '|kg|' + loTxt
    if (key !== this._lastYTxt) {
      this._lastYTxt = key
      this.setData({ yHi: hiTxt, yUnit: 'kg', yLo: loTxt })
    }
  },

  /* ---------- BLE ---------- */
  /* 固件标定系数下发（打包协议里由配置包携带；旧格式由每帧第 2 通道携带） */
  applyB(bb) {
    if (!isFinite(bb) || bb <= 0) return
    if (this._bFix > 0 && Math.abs(bb - this._bFix) / bb > 0.5 && !this._bFixWarned) {
      this._bFixWarned = true
      this._bFix = 0; this._signFix = 1
      try { wx.removeStorageSync(BFIX_KEY); wx.removeStorageSync(SIGN_KEY) } catch (e) {}
      wx.showToast({ title: '已清除过期本地系数，改用固件标定', icon: 'none', duration: 3000 })
    }
    this._b = this._bFix > 0 ? this._bFix : bb
  },

  /* 处理一个入库点（160Hz 档；KEEP_DIV=1 时是 320Hz 原始点）。t 由固件采样节拍精确重建（不是 Date.now），
     否则同一毫秒内 3 个点 t 相同，segFeatures 里 T<=0 / 除以 T 会直接炸。 */
  /* allowUi=false 用于打包帧的前 4 个点：同一包 5 个点共享 wall，
     若第 1 点就刷 UI，读数会是包内最旧的点，白等 4×3.125=12.5ms。
     只在包末点（或旧格式单帧）允许刷 UI，取到的永远是最新采样。 */
  ingestPoint(R, t, wall, bb, absKg, allowUi) {
    if (!isFinite(R)) return
    /* ★ v91 暂停记账：t 是固件 seq 重建的设备时间，暂停期间照常推进。
       暂停中只记最后设备时刻；恢复首帧把它与当前设备时刻之差累加进 skip，
       后续入库 t 一律减 skip —— _frames / 判定 / 图表 / 音高锚拿到连续时间轴。 */
    const tDev = t
    if (this._pauseResumePending) {
      /* skip = 恢复首帧设备时刻 −「暂停前最后入库点的下一点」本该在的设备时刻。
         减掉后 tIn 恰好接上暂停前的时间轴，不多一帧也不留大空洞。 */
      if (this._pauseLastDevT !== null) {
        this._pauseSkipT += Math.max(0, tDev - (this._pauseLastDevT + this._sampleDtMs * KEEP_DIV))
      }
      this._pauseResumePending = false
    }
    const tIn = tDev - (this._pauseSkipT || 0)
    if (bb !== null && bb !== undefined) this.applyB(bb)
    this._lastR = R

    /* ★ 用 B_FALLBACK 兜底，绝不让「配置包晚到 / 清了本地系数」把同一段录制
       切成「前半 counts、后半 kg」两种量纲：analyze 只认 p.kg，混了必误判。
       固件同样以 329575 为默认标定，两端口径天然一致。 */
    const bbEff = this._b > 0 ? this._b : B_FALLBACK
    const cal = true
    /* _R0 未冻结时旧版每点都 slice+map+排序求中位数（160 点/秒 × 400 项窗），
       在真机 JSCore 上是持续 GC 压力。窗口 2.5s、中位数极缓变，100ms 刷新一次等价，
       且就绪后直接走 _R0，热路径彻底消失。 */
    let base = this._R0
    if (base === null) {
      if (!this._baseCache || wall - this._baseCacheT >= 100) {
        const arr = this._shortBuf.slice(this._shortHead || 0).map(x => x.R)
        this._baseCache = arr.length ? med(arr) : R
        this._baseCacheT = wall
      }
      base = this._baseCache
    }
    const sgn = this._bFix > 0 ? this._signFix : 1
    const kg = SIGN_DISPLAY * sgn * (R - base) / bbEff

    this._shortBuf.push({ t: wall, R })
    /* 高帧率下短窗数百项，每点一次 shift() 会造成大量元素搬移/秒；
       改成头指针定期截断，O(1) 摊还，行为完全等价。 */
    while (this._shortHead < this._shortBuf.length &&
           wall - this._shortBuf[this._shortHead].t > SHORTBUF_MS) this._shortHead++
    if (this._shortHead > 256) {
      this._shortBuf = this._shortBuf.slice(this._shortHead)
      this._shortHead = 0
    }

    /* ★ v91 暂停 = 本段仍在（recording=true）但不入库，也不跑预览判定 */
    if ((this.data.recording && !this.data.paused) || this.data.calibrating) {
      this._pauseLastDevT = tDev   /* v91 暂停恢复的接续基准 */
      // 段起点待定：只在该段第一帧到达时补一次（显式布尔，不靠 t===0 猜）
      if (this.data.recording && !this.data.paused && this._segId && this._segStartPending) {
        this._segStartT = tIn
        this._segStartPending = false
        const log = this._segLog.find(s => s.id === this._segId)
        if (log) log.t0 = t
      }
      // 每一帧都固化「当时」的标签，而不是导出时统一取当前值。
      // 这样采样中途切模式 / 改 subject / 改 trial 都不会把前面的帧写串。
      // 无帧数上限：每一帧都入库，录多久由老师自己决定
      this._frames.push({
        t: tIn, w: wall, R, kg, dR: R - base,
        mode: this.data.modeKey || '',
        purpose: this.data.purpose || '',
        subject: this.data.subject || 'S1',
        trial: this.data.trial || 1,
        targetHz: this.data.freqHz || 0,
        segId: this._segId || 0,
        segStartT: this._segStartT || 0,
        segT: (this._segStartT ? (tIn - this._segStartT) / 1000 : 0)
      })
      /* ★ v88 方案②：旁路保形平滑，O(11) 零分配，不写进帧对象、不进判定 */
      sgPush(tIn, kg, 1000 / (this._expectHz || EFF_HZ))
      this.maybeLongHint()
      this._count++; this._sum += (RAW_DISPLAY ? (R - base) : kg)
      if ((RAW_DISPLAY ? (R - base) : kg) > this._peak) this._peak = (RAW_DISPLAY ? (R - base) : kg)
    }

    // 帧率统计：按【点数】算（目标 EFF_HZ = 160 点/秒），每秒一次
    this._hzCount++
    if (wall - this._hzMark >= 1000) {
      this._hzVal = this._hzCount * 1000 / (wall - this._hzMark || 1000)
      this._hzMark = wall; this._hzCount = 0
    }

    // 读数 UI 节流：只在批末点刷，8.33Hz（由 BATCH_MS=120 决定）
    if (allowUi !== false && wall - this._lastUi >= UI_MS) {
      this._lastUi = wall
      const anchor = this._TARE0 !== null ? this._TARE0 : null
      const dR = anchor !== null ? (R - anchor) : null
      const selfAbs = this.absKgNow()
      const showAbs = selfAbs !== null ? selfAbs : (absKg !== null && absKg !== undefined && isFinite(absKg) ? absKg : null)
      const absTxt = RAW_DISPLAY
        ? (dR === null ? '--' : String(Math.round(dR)))
        : (showAbs === null ? '--' : (cal ? this.fmtKg(showAbs) : showAbs.toFixed(2)))
      // 不再按 1kg 预紧给绿勾：当前力只作观察，就绪由按钮直接完成
      const ok = showAbs !== null && isFinite(showAbs)
      let hint = ''
      if (this.data.phase === 2) {
        if (showAbs === null) hint = '等待读数…'
        else hint = '保持呼末静止 1~2 秒 → 点「就绪」即归零（不校验预紧，当前值直接当基线）'
      }
      this._diag.tSet = Date.now()
      /* ★ v85 差分提交：读数每 120ms 一次、约 20 个字段，其中多数（单位/来源/符号/
         期望帧率/提示）整段录制都不变。只把变化字段送过逻辑层→视图层桥，
         显著减少跨线程序列化与视图层 diff，静止时常常只剩 2~4 个键。 */
      const nextUi = {
        currentForce: RAW_DISPLAY ? String(Math.round(R)) : this.fmtVal(kg),
        unit: RAW_DISPLAY ? 'counts' : (cal ? 'kg' : 'counts'),
        absForce: absTxt, absUnit: RAW_DISPLAY ? 'ΔR counts' : (cal ? 'kg' : '估算kg'),
        absOk: ok, absHint: hint,
        slope: cal ? this._b.toFixed(1) : '--',
        frameHz: this._hzVal.toFixed(1),
        expectHz: Math.round(this._expectHz),
        lagHint: this._lagHint, mtuHint: this._mtuHint,
        rawR: String(Math.round(R)),
        deltaR: dR === null ? '--' : String(Math.round(dR)),
        bSrc: this._bFix > 0 ? '本地校正' : '固件',
        diagTip: RAW_DISPLAY ? '' : ((Math.abs(R - (this._R0 !== null ? this._R0 : (this._TARE0 !== null ? this._TARE0 : R))) < this._b * 0.02 && this._b > 100000)
          ? '⚠ b 偏大：ΔR 被压成 0.00 → 施加已知力后点「按已知力校正」' : ''),
        signTxt: (this._bFix > 0 && this._signFix < 0) ? '−' : '+',
        frameCount: this._frames.length,
        peak: isFinite(this._peak) ? (RAW_DISPLAY ? String(Math.round(this._peak)) : this.fmtVal(this._peak)) : '0',
        average: this._count ? (RAW_DISPLAY ? String(Math.round(this._sum / this._count)) : this.fmtVal(this._sum / this._count)) : '0',
        /* ★ 不把 this.data 的其它写入者（诊断/重置）读回来再提交，避免覆盖 */
      }
      /* ★ 直接对 this.data 比较：其它 setData 路径（重置、诊断报告）天然同步，
         不需要第二份缓存，也不会出现「缓存以为没变、界面其实已被改」的漏提交。 */
      const diff = {}
      let changed = 0
      for (const k in nextUi) {
        if (this.data[k] !== nextUi[k]) { diff[k] = nextUi[k]; changed++ }
      }
      if (changed) this.setData(diff, () => this.diagUiDone())
      else this.diagUiDone()
    }
    // ★ 画布宽度/跟随/绘图一律交给 CHART_MS 的 chartLoop，绝不在每个 BLE 帧里做。
  },

  /* ===== 延迟分段探针 =====
     四个环节：① 帧到达间隔（BLE 交付 + 微信回调排队）
              ② 回调内解析+ingest 32 点（逻辑层）
              ③ setData 调用→回调（逻辑层→视图层渲染）
              ④ 墙钟滞后 lag（队列积压，已有）
     全为 O(1) 打点，1Hz 才排序汇总，不引入新的延迟源。 */
  resetDiag() {
    this._diag = { gap: [], proc: [], ui: [], draw: [], rx: {},
      tArrive: 0, tSet: 0, lastArrive: 0, lastRep: 0, n: 0 }
    this.setData({ perfHint: '' })
  },
  /* ★ v85 环形写替代 shift()：DIAG_N=100 时每点一次数组搬移，改为 O(1) 覆盖。
     诊断汇总仍用 filter/sort 只读，语义不变。 */
  diagPush(arr, v) {
    if (arr.length < DIAG_N) { arr.push(v); return }
    arr._p = ((arr._p || 0) + 1) % DIAG_N
    arr[arr._p] = v
  },
  /* 识别到一帧就打点：帧长 + 与上一帧的到达间隔 */
  diagFrameStart(wall, rxLen) {
    const d = this._diag
    d.tArrive = wall
    d.rx[rxLen] = (d.rx[rxLen] || 0) + 1
    if (d.lastArrive) this.diagPush(d.gap, wall - d.lastArrive)
    d.lastArrive = wall
    d.n++
  },
  /* 整帧回调处理完毕（含 32 点 ingest） */
  diagFrameEnd() { this.diagPush(this._diag.proc, Date.now() - this._diag.tArrive) },
  diagUiDone() {
    const d = this._diag
    if (d.tSet) { this.diagPush(d.ui, Date.now() - d.tSet); d.tSet = 0 }
    this.diagReport(Date.now())
  },
  /* 1Hz 汇总：p50/p95/max 三档，抖动比均值更能说明问题 */
  diagReport(wall) {
    const d = this._diag
    if (wall - d.lastRep < 1000) return
    d.lastRep = wall
    const f = (a) => pctl(a, 0.5) + '/' + pctl(a, 0.95) + '/' + Math.max.apply(null, a.length ? a : [0])
    const rx = Object.keys(d.rx)
    let rxTxt = rx.length ? rx.sort((a, b) => d.rx[b] - d.rx[a]).join('/') + 'B' : '无'
    if (rx.length > 3) rxTxt = rx.slice(0, 3).join('/') + 'B…'
    const pi = this._plotInfo
    const txt = '⏱ 分段延迟 p50/p95/max(ms) · 到达 ' + f(d.gap) +
      ' · 处理 ' + f(d.proc) + ' · 渲染 ' + f(d.ui) +
      ' · 绘制 ' + pctl(d.draw, 0.5) + '/' + pctl(d.draw, 0.95) + '/' +
      Math.max.apply(null, d.draw.length ? d.draw : [0]) +
      ' | 帧长 ' + rxTxt + ' | 滞后 ' + Math.round(this._lagMs) +
      'ms | 年龄 ' + Math.round(this._ageMs) + 'ms' +
      (this._ageHist.length >= 10 ? ' | 斜率 ' + (this._ageSlopeMs >= 0 ? '+' : '') +
        Math.round(this._ageSlopeMs) + 'ms/s' : '') +
      (this._dropTotal ? ' | 丢帧 ' + this._dropTotal + '/' + CATCHUP_MAX_DROP : '') +
      ' | 窗 ' + (pi ? pi.drawn + '/' + pi.winPts + (pi.envelope ? ' 包络' : ' 逐点') : '-') +
      ' · ' + (pi ? pi.cols : 0) + '列 · 上限 ' + RATE_CAP_HZ + '点/秒 · 已录 ' + this._frames.length + ' 帧'
    if (txt !== this.data.perfHint) this.setData({ perfHint: txt })
    /* ★ v88 方案②：1Hz 佐证行，与 perfHint 同帧提交，差分 setData 不增负担 */
    const R = SG_RING
    if (R.n > 0) {
      const last = sgPhys(R.n - 1), fd = sgFidelity()
      const sg = '保形平滑 SG n=11 p=3 · 当前斜率 ' + R.d1[last].toFixed(2) +
        ' kg/s · 峰值保真 SG ' + fd.keepSm.toFixed(0) + '% / 移动平均 ' +
        fd.keepMa.toFixed(0) + '% · 滞后 ' + SG_CFG.lagMs + 'ms（旁路佐证，不进判定）'
      if (sg !== this.data.sgHint) this.setData({ sgHint: sg })
    } else if (this.data.sgHint) this.setData({ sgHint: '' })
  },
  copyDiag() {
    const t = this.data.perfHint || '（还没有诊断数据，等 1 秒）'
    wx.setClipboardData({ data: t, success: () => wx.showToast({ title: '已复制，贴给我即可定位', icon: 'none' }) })
  },

  registerBLEListener() {
    if (this._listenerOn) return
    this._listenerOn = true
    wx.onBLECharacteristicValueChange((res) => {
      const cid = res.characteristicId || ''
      // 只有确认连的是 cddf1002 数据特征时才严格按 UUID 过滤；
      // getService 回退到别的 notify 特征时放宽，否则帧全被丢、读数恒空。
      if (cid && !isDataChar(cid) && this._charIsData !== false) return
      const ab = res.value
      if (!ab) return
      const u8 = new Uint8Array(ab)
      // phyphox 的实验描述帧，头 7 字节是 "phyphox"
      if (u8.length >= 7 && u8[0] === 112 && u8[1] === 104 && u8[2] === 121 &&
          u8[3] === 112 && u8[4] === 104 && u8[5] === 111 && u8[6] === 120) return
      if (u8.length < 8) return
      const dv = new DataView(ab)
      const n = Math.floor(u8.length / 4)
      const wall = Date.now()
      this._diag.tArrive = wall

      /* ================= v14 单帧批协议 =================
         固件每 120ms 只发【一个】172B 帧，自洽包含帧头与 38 点：
           [MAGIC, seq, b, signDir, dt, R0..R37]  = 43 float
         收到即解，不再缓存数据帧等独立批尾帧 —— 少一个 notify、少一层时序，
         逻辑层也不会因为要等第二帧而把回调排队（v7 仍有堆积的主因）。 */
      const first = n >= 1 ? dv.getFloat32(0, true) : 0

      // ① v14 大帧：43 float = 172B（需 MTU 协商成功）
      if (n === FRAME_FLOATS && first < FW_MAGIC * 0.5) {
        /* ★ 探针：一进门就记帧长与到达间隔，后续任何分支都不漏样本 */
        this.diagFrameStart(wall, u8.length)
        this.applyB(dv.getFloat32(2 * 4, true))
        this._fwSign = dv.getFloat32(3 * 4, true)
        const dt = dv.getFloat32(4 * 4, true)
        const seqF = dv.getFloat32(1 * 4, true)
        if (isFinite(dt) && dt > 1 && dt < 50) {
          this._sampleDtMs = dt
          this._batchMs = BATCH_MS              // ★ 帧周期由 120ms 定时决定，与点数无关
        }
        const bSeq = isFinite(seqF) && seqF >= 0 ? Math.round(seqF) : (this._batchSeq + 1)
        this._bigSeen = true
        if (this._mtuHint) { this._mtuHint = ''; this.setData({ mtuHint: '' }) }

        /* ★ seq 倒退 = 固件重启 / 重新广播但小程序没走断开重连。
           若不处理，tBase 突然变小会让 lag 算出巨大正值 → 年龄诊断失真。 */
        if (this._batchSeq >= 0 && bSeq < this._batchSeq) {
          this._batchSeq = bSeq
          this._wall0 = wall; this._tAcc0 = bSeq * this._batchMs
          // 固件重启 = 新会话，绝对锚一并重建（这不是「快进」，旧队列已不存在）
          this._ageWall0 = wall; this._ageSeq0 = bSeq
          this._ageMs = 0; this._dropLeft = CATCHUP_MAX_DROP; this._dropTotal = 0; this._dropHealthy = 0
          this._ageHist = []; this._ageSlopeMs = 0; this._ageGrowing = false
          this._lagMs = 0; this._lagSkip = 0; this._lagHint = ''
          this.setData({ lagHint: '' })
          this.diagFrameEnd(); return
        }
        /* 丢批检测：seq 跳变说明整帧 notify 丢了。时间轴仍按 seq 严格重建，
           丢的批留下 120ms 空洞，不会把前后两段波形粘在一起造成误判。 */
        if (this._batchSeq >= 0 && bSeq > this._batchSeq + 1) {
          this._lostBatches += (bSeq - this._batchSeq - 1)
        }
        this._batchSeq = bSeq

        /* ★ 数据年龄（绝对偏移）：这帧的 seq 本该在 _ageWall0+(seq-seq0)×batchMs 被采到，
           收到时刻减它 = 它已经落后多久。锚点只在连接首帧/固件重启建立，运行中不挪动。
           ★ 旧版用「增量 lag」判积压，而锚点建在收到第一帧时，恒定偏移会被锚点吸收：
             队列堆了 10 秒、交付节奏仍 100ms 时 lag 恒为 0 → 诊断显示「滞后 0ms」却慢 10 秒。
             且旧版快进 10 帧就把锚点挪到当前旧帧「承认旧帧为新基准」，队列一帧没少，
             偏移被永久合法化 —— 这就是延迟越跑越大、之后固定十几秒的根因。 */
        const tBase = bSeq * this._batchMs
        if (!this._wall0) {
          this._wall0 = wall; this._tAcc0 = tBase
          this._ageWall0 = wall; this._ageSeq0 = bSeq
          this._cfgSeen = true
        }
        const lag = wall - (this._wall0 + (tBase - this._tAcc0))   // 只读：增量偏移
        const ageMs = wall - (this._ageWall0 + (bSeq - this._ageSeq0) * this._batchMs)
        this._ageMs = ageMs
        this._lagMs = Math.max(0, lag)

        /* ★ v11：年龄只作【只读诊断】，绝不据此丢任何一帧。
           历史：v7~v10 反复出现「十来秒后卡住 / 几秒就卡住 / 快进 244 帧已录 0 帧」，
           根因全在「数据落后 → 丢旧帧追最新」这一动作本身：
             · 交付速率不足时丢一帧补一帧，队列永不排空 → 永远出不来
             · 滞回缺口 / 自锁 / 单帧趋势误判，让良性 0.3~0.6s 偏移也触发冻结
           而链路本身早已健康：8.33 notify/秒、172B 单帧、绘图预算、绝对年龄锚都在。
           现在删掉整个追最新状态机，任何偏移下曲线与读数都持续在动，
           CSV/判定拿到完整数据；真交付不足只提示「建议断开重连」让 BLE 重新协商。
           代价如实说：>2s 偏移时显示的是稍旧的数据，但曲线仍在走，不是冻屏。 */
        /* ★ v13 年龄斜率：滚动 30 帧算「年龄每秒涨多少 ms」。
           恒定 1.9s 偏移不可怕，可怕的是它一直在涨 —— 那说明交付 D < 生产 P，
           重连前会无限累积。斜率放诊断行，文案保持固定不带数字。 */
        this._ageHist.push(ageMs)
        if (this._ageHist.length > AGE_SLOPE_WIN) this._ageHist.shift()
        const slope = this._ageHist.length >= 10
          ? (ageMs - this._ageHist[0]) / (this._ageHist.length - 1) * (1000 / this._batchMs)
          : 0
        this._ageSlopeMs = slope
        this._ageGrowing = slope > AGE_SLOPE_GROW

        const hint = this._ageGrowing
          ? '⚠ 交付速率持续不足 · 建议断开重连让 BLE 重新协商；数据仍在持续记录'
          : (ageMs > AGE_HARD_LIMIT_MS
              ? '⚠ 数据落后 · 建议断开重连（数据仍在持续记录）'
              : (ageMs > AGE_WARN_MS ? '⏱ 数据相位偏移（仍在实时更新）' : ''))
        /* 固定文案不带数字（数字在 1Hz 的 perfHint「年龄 / 斜率」里）：
           状态之间切换才 setData，不会因抖动反复刷视图层。 */
        if (hint !== this._lagHint) { this._lagHint = hint; this.setData({ lagHint: hint }) }

        /* ★ v13：丢帧只在【逻辑层是瓶颈】时才启用。
           年龄 = 队列深度，由 固件入队 P 与 BLE 出队 D 之差决定；notify 已出队，
           是否 ingest 不改变队列，也不改变 ageMs（它按 seq+墙钟算）。
           只有「回调变轻 → 微信连交存货」能让 D 变大，故处理/绘制 p95 高时才丢。
           链路本来就闲时（截图 处理 3/4/4、绘制 12/23/33）丢帧是纯丢数据、零收益，
           此时应提示重连重新协商连接间隔，而不是扔数据。
           配额仍为 3 帧硬上限，无自锁、无滞回死区、无「一直丢到排空」的吸收态。 */
        const logicBusy = pctl(this._diag.proc, 0.95) > LOGIC_BUSY_PROC_MS ||
                          pctl(this._diag.draw, 0.95) > LOGIC_BUSY_DRAW_MS
        if (logicBusy && ageMs >= this._batchMs && this._dropLeft > 0) {
          this._dropLeft--
          this._dropTotal++
          this._dropHealthy = 0
          this.diagReport(wall)   // 1Hz 诊断照常更新，界面不会看起来全死
          this.diagFrameEnd(); return
        }
        /* 配额重置：必须连续 20 帧队列真健康，避免持续交付不足时反复获得配额 */
        if (ageMs < this._batchMs) {
          this._dropHealthy++
          if (this._dropHealthy >= CATCHUP_SETTLE_FRAMES &&
              this._dropLeft < CATCHUP_MAX_DROP) {
            this._dropLeft = CATCHUP_MAX_DROP
            this._dropHealthy = 0
          }
        } else this._dropHealthy = 0

        /* 晶振慢漂移跟踪：固件 320SPS 与手机墙钟长期有 ppm 级偏差，
           录几十分钟后 age 会自己缓慢爬升。仅在链路健康时以 0.2%/帧
           （时间常数 ≈8 分钟）微调绝对锚，吸收的是缓慢漂移，不影响数据。 */
        if (Math.abs(ageMs) < LAG_LIMIT_MS / 3) this._ageWall0 += ageMs * 0.002

        /* ★ 2:1 等距抽取：固件仍 320SPS 全量发，这里只入库 k % KEEP_DIV === 0 的点，
           得到 160 点/秒。t 用该点【真实采样时刻】，时间轴仍严格等间隔 6.25ms，
           判定内核按实测 hz 自适应，TH 无需重标。末个保留点才允许刷读数(10Hz 不变)。 */
        for (let k = 0; k < BATCH_N; k++) {
          if (KEEP_DIV > 1 && k % KEEP_DIV !== 0) continue
          this.ingestPoint(dv.getFloat32((FRAME_HDR + k) * 4, true),
                           tBase + k * this._sampleDtMs,
                           wall, null, null, k === BATCH_N - KEEP_DIV)
        }
        this.diagFrameEnd()
        return
      }

      // ② 20B / 5 个普通 R：旧 v6 小包，或 v14 大帧被 MTU 截断后的残包
      if (n === 5) {
        if (!this._bigSeen) {
          const hint = '⚠ 只收到 20B 小包：若已刷 v14 固件，说明 MTU 未协商成功（Android 需 wx.setBLEMTU）；当前按旧协议兼容'
          if (hint !== this._mtuHint) { this._mtuHint = hint; this.setData({ mtuHint: hint }) }
        }
        const seq = this._pktSeq || 0
        this._pktSeq = seq + 1
        const tb = this._tAccum
        this._tAccum += this._packDtMs
        for (let k = 0; k < PACK_N; k++) {
          this.ingestPoint(dv.getFloat32(k * 4, true), tb + k * this._sampleDtMs,
                           wall, null, null, k === PACK_N - 1)
        }
        return
      }

      /* 旧固件兼容：2/3/4 通道（[R,b] / [t,R,b] / [t,R,b,absKg]） */
      let tMs = null, R, bb, absKg = null
      if (n >= 4) {
        tMs = dv.getFloat32(0, true); R = dv.getFloat32(4, true)
        bb = dv.getFloat32(8, true); absKg = dv.getFloat32(12, true)
      } else if (n >= 3) {
        tMs = dv.getFloat32(0, true); R = dv.getFloat32(4, true); bb = dv.getFloat32(8, true)
      } else {
        R = dv.getFloat32(0, true); bb = dv.getFloat32(4, true)
      }
      if (!this._tOrigin) this._tOrigin = wall
      const t = (tMs !== null && isFinite(tMs)) ? tMs : (wall - this._tOrigin)
      this.ingestPoint(R, t, wall, bb, absKg)
    })

    wx.onBLEConnectionStateChange((r) => {
      if (!r.connected) {
        this.stopChartLoop()
        this._TARE0 = null; this._R0 = null
        this._tOrigin = 0; this._pktSeq = 0; this._segStartPending = false
        this._wall0 = 0; this._tAcc0 = 0; this._tAccum = 0; this._lagMs = 0; this._lagSkip = 0; this._lagHint = ''; this._cfgSeen = false
    this._ageWall0 = 0; this._ageSeq0 = 0; this._ageMs = 0;
    this._dropLeft = CATCHUP_MAX_DROP; this._dropTotal = 0; this._dropHealthy = 0;
    this._ageHist = []; this._ageSlopeMs = 0; this._ageGrowing = false;
    this._baseCache = 0; this._baseCacheT = 0
        this.resetDiag()
        this._sampleDtMs = SAMPLE_DT_MS; this._packDtMs = PACK_DT_MS; this._expectHz = EFF_HZ
        this._batchMs = BATCH_MS; this._batchSeq = -1
        this._bigSeen = false; this._mtuHint = ''; this._lostBatches = 0; sgReset()
        this._hzVal = 0; this._hzCount = 0; this._connecting = false
        this.setData({
          connected: false, phase: 0, recording: false, calibrating: false,
          paused: false, segEnded: false,
          currentForce: '0', frameHz: '0.0', lagHint: '', mtuHint: '', perfHint: '', sgHint: '', absForce: '--', absOk: false,
          modeIdx: -1, modeKey: '', modeLabel: '未选择', judgeOn: false,
          absHint: '', tareText: '--',
          segId: 0, segLog: [], segLogText: '',
          stepHint: '第 1 步：点「连接腰带」（当前显示 kg）'
        })
        wx.showToast({ title: '腰带断开，需重新归零', icon: 'none' })
      }
    })
  },
  initBLE() {
    this.registerBLEListener()
    wx.showLoading({ title: '初始化蓝牙', mask: true })
    wx.openBluetoothAdapter({
      success: () => { wx.hideLoading(); this.startScan() },
      fail: (err) => {
        wx.hideLoading(); console.log('openBluetoothAdapter fail', err)
        wx.showToast({ title: '蓝牙初始化失败：开手机蓝牙 + 定位，给微信蓝牙/位置权限', icon: 'none', duration: 3500 })
      }
    })
  },
  /* 是否腰带：不再只认广播名 KSST_Belt。
     phyphoxBLE 在部分手机/基础库上 name 为空、被截断，甚至显示成 phyphox；
     同时按广播里通告的 cddf1001 服务 UUID 认，最稳。 */
  isBeltDevice(d) {
    const nm = String(d.name || d.localName || '')
    const u = nm.toUpperCase()
    if (u.indexOf('KSST') >= 0 || u.indexOf('PHYPH') >= 0) return true
    const su = (d.advertisServiceUUIDs || []).map(x => String(x).toUpperCase())
    return su.some(x => x.indexOf('CDDF1001') >= 0 || x.indexOf(SERVICE_KEY.toUpperCase()) >= 0)
  },
  /* 收集附近设备：自动认不出时给用户手动点，避免「广播名不匹配 = 永远连不上」 */
  collectDevice(d) {
    if (!d || !d.deviceId) return
    const id = String(d.deviceId)
    if (this._nearby.some(x => x.deviceId === id)) return
    if (this._nearby.length >= 12) return
    this._nearby.push({
      deviceId: id,
      name: String(d.name || d.localName || '未知设备'),
      rssi: Number(d.RSSI || 0)
    })
    this.setData({ nearby: this._nearby.slice() })
  },
  handleDevices(list) {
    (list || []).forEach(d => {
      this.collectDevice(d)
      if (this.isBeltDevice(d) && !this.data.connected && !this._connecting) {
        this.endScan()
        this.connect(d.deviceId)
      }
    })
  },
  endScan() {
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null }
    if (this._scanPoll) { clearInterval(this._scanPoll); this._scanPoll = null }
    if (this._scanRetry) { clearTimeout(this._scanRetry); this._scanRetry = null }
    wx.stopBluetoothDevicesDiscovery(); wx.hideLoading()
    this.setData({ nearby: [], scanMsg: '' })
  },
  startDiscovery(extra) {
    /* 不传 services：iOS 上空 services 数组会退化成「不匹配任何服务」，一个设备都扫不到。
       微信默认即不过滤，这里显式省略该字段。 */
    const opt = Object.assign({ allowDuplicatesKey: true }, extra || {})
    wx.startBluetoothDevicesDiscovery(Object.assign(opt, {
      success: () => console.log('scan start phase', this._scanPhase, opt),
      fail: (e) => { console.log('scan fail', e); wx.hideLoading(); wx.showToast({ title: '扫描启动失败：检查微信蓝牙/定位权限', icon: 'none', duration: 3000 }) }
    }))
  },
  startScan() {
    wx.showLoading({ title: '扫描腰带', mask: true })
    this._nearby = []
    this._scanPhase = 0
    this.setData({ nearby: [], scanMsg: '' })
    if (!this._foundOn) {
      this._foundOn = true
      wx.onBluetoothDeviceFound((res) => this.handleDevices(res.devices))
    }
    this.startDiscovery()

    // iOS 首包常把 name 留空、只放进模块缓存；定时拉已发现列表兜底。
    if (this._scanPoll) clearInterval(this._scanPoll)
    this._scanPoll = setInterval(() => {
      wx.getBluetoothDevices({
        success: (r) => this.handleDevices(r.devices),
        fail: () => {}
      })
    }, 2000)

    // 4 秒一个设备都没看到 → 重启一次扫描（部分机型首次 start 会静默失败），
    // 第二次带 phyphox 服务 UUID 再试，仍不行就继续不带 services 的全扫。
    if (this._scanRetry) clearTimeout(this._scanRetry)
    this._scanRetry = setTimeout(() => {
      if (this.data.connected || this._connecting || this._nearby.length) return
      wx.stopBluetoothDevicesDiscovery()
      this._scanPhase = 1
      this.startDiscovery({ services: [PHY_SERVICE] })
    }, 4000)

    if (this._scanTimer) clearTimeout(this._scanTimer)
    this._scanTimer = setTimeout(() => {
      this.endScan()
      if (this.data.connected) return
      const n = this._nearby.length
      const msg = n
        ? ('没自动认出腰带 · 附近发现 ' + n + ' 个设备，点名字可手动连接（若看到 ESP32 / phyphox 相关名就点它）')
        : '没扫到任何蓝牙设备：① 手机蓝牙与定位都要开 ② 给微信蓝牙/位置权限 ③ 确认 ESP32 没有被另一台手机或调试器连着（BLE 被连上后会停止广播）'
      // endScan 清空了 nearby，这里用本地快照重新放回
      this.setData({
        nearby: n ? this._nearby.slice() : [],
        scanMsg: msg
      })
      wx.showToast({ title: n ? ('没自动匹配，附近 ' + n + ' 个设备可手动选') : '没扫到设备：查权限 / 确认没被别的设备连着', icon: 'none', duration: 3500 })
    }, 12000)
  },
  connectDevice(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    this.endScan()
    this.connect(id)
  },
  connect(deviceId) {
    // 一轮 onBluetoothDeviceFound 可能给多台 KSST 设备，success 回来前别重复建连
    if (this._connecting || this.data.connected) return
    this._connecting = true
    wx.createBLEConnection({
      deviceId, timeout: 10000,
      success: () => {
        this._connecting = false
        this.setData({
          connected: true, deviceId, phase: 1,
          stepHint: '第 2 步：把腰带平放桌面、不要受力，点「归零」'
        })
        wx.showToast({ title: '已连接', icon: 'success' })
        /* ★ 大 MTU 协商：v7 的 128B 数据帧在默认 ATT_MTU=23（payload 20B）下
           会被静默截断，必须先协商。
           - Android 5.1+ / 微信客户端 8.0.9+ / 基础库 2.11.0+：wx.setBLEMTU 生效
           - iOS 因系统限制不支持该 API（调用会 fail，正常），但 iOS 会由系统
             自动发起 MTU Exchange 给到 185（payload 182），足够装 128B。
           固件 PhyphoxBLE::setMTU(182) 在实验描述里 emit mtu 属性，双端一致。 */
        this.negotiateMTU(deviceId)
        this.getService(deviceId)
      },
      fail: (e) => { this._connecting = false; console.log('connect fail', e); wx.showToast({ title: '连接失败', icon: 'none' }) }
    })
  },
  negotiateMTU(deviceId) {
    if (typeof wx.onBLEMTUChange === 'function') {
      try {
        wx.onBLEMTUChange((r) => {
          const mtu = r && r.mtu
          if (!mtu) return
          const payload = mtu - 3
          const ok = payload >= FRAME_FLOATS * 4  // 至少装得下一个 172B 单帧
          const hint = ok
            ? ''
            : ('⚠ 协商 MTU=' + mtu + '（payload ' + payload + 'B）装不下 ' + (FRAME_FLOATS * 4) + 'B 单帧：数据会被截断')
          this.setData({ mtuHint: hint })
          console.log('BLE MTU =', mtu, 'payload =', payload)
        })
      } catch (e) {}
    }
    if (typeof wx.setBLEMTU !== 'function') {
      // 基础库 < 2.11.0：Android 无法主动请求，只能靠系统默认值；iOS 本来也不用调
      console.log('wx.setBLEMTU 不可用（基础库过旧）')
      return
    }
    try {
      const ret = wx.setBLEMTU({
        deviceId, mtu: MTU_ATT,
        success: (r) => console.log('setBLEMTU ok', r && r.mtu),
        fail: (e) => {
          // iOS 固定 fail（系统限制），忽略；Android 失败才有诊断价值
          console.log('setBLEMTU 未生效（iOS 属正常）', e && e.errMsg)
        }
      })
      // Promise 风格实现会额外返回 Promise，吞掉 iOS 上的 rejection
      if (ret && typeof ret.catch === 'function') ret.catch(() => {})
    } catch (e) { console.log('setBLEMTU 调用异常（iOS 属正常）', e) }
  },

  getService(deviceId) {
    wx.getBLEDeviceServices({
      deviceId,
      success: (sRes) => {
        let serviceId = ''
        sRes.services.forEach(s => { if (!serviceId && isDataService(s.uuid)) serviceId = s.uuid })
        if (!serviceId) { wx.showToast({ title: '已连上但没找到 cddf1001：确认刷的是 KSST 固件', icon: 'none', duration: 3500 }); return }
        this.setData({ serviceId })
        wx.getBLEDeviceCharacteristics({
          deviceId, serviceId,
          success: (cRes) => {
            let charId = ''
            cRes.characteristics.forEach(c => { if (!charId && isDataChar(c.uuid)) charId = c.uuid })
            if (!charId) cRes.characteristics.forEach(c => { if (!charId && (c.properties.notify || c.properties.indicate)) charId = c.uuid })
            if (!charId) { wx.showToast({ title: '没找到 cddf1002 数据特征', icon: 'none' }); return }
            this._charIsData = isDataChar(charId)
            this.setData({ charId })
            wx.notifyBLECharacteristicValueChange({
              deviceId, serviceId, characteristicId: charId, state: true,
              success: () => console.log('✅ Notify 开启'),
              fail: (err) => { console.log('❌ Notify 失败', err); wx.showToast({ title: '数据监听开启失败', icon: 'none' }) }
            })
          },
          fail: (e) => console.log('getCharacteristics fail', e)
        })
      },
      fail: (e) => console.log('getServices fail', e)
    })
  },

  /* ---------- 练习设置：点模式即开始（急吸急呼先弹窗选档位） ---------- */
  onModeTap(e) {
    const i = Number(e.currentTarget.dataset.i)
    const m = UI_MODES[i]
    if (!m) return
    if (this.data.phase < 3) {
      wx.showToast({ title: '先完成归零 → 就绪', icon: 'none', duration: 2500 }); return
    }
    if (this.data.calibrating) {
      wx.showToast({ title: '先完成个体校准', icon: 'none', duration: 2500 }); return
    }
    if (this.data.segEnded) {
      wx.showToast({ title: '本段已结束，请先点「清空本段」', icon: 'none', duration: 2500 }); return
    }
    /* 监测录制中不允许切模式：判定内核按整段单一模式跑 */
    if (this.data.recording && !this.data.sampleMode) {
      wx.showToast({ title: '监测一段只判一个模式；想连续切换请勾「采样模式」', icon: 'none', duration: 3000 })
      return
    }
    // 走到这里，recording=true 必然是采样模式：不清空、不中断，选完档位开新段
    const switching = this.data.recording
    /* ★ 急吸急呼：先弹出档位弹窗（1秒2/3/4/5次），选完才开录/切段，
       这样每一帧都能带上「当时测的是哪一档」的标签。 */
    if (m.key === 'fast_fast') {
      this._pendingFreq = { i, m, switching }
      this.setData({ freqModal: true, freqSwitching: switching })
      return
    }
    this.beginMode(i, m, 0, switching)
  },

  /* 弹窗选档：target_hz 固化到后续每一帧、段日志、CSV 与判定 */
  onFreqChoose(e) {
    const hz = Number(e.currentTarget.dataset.hz)
    if (FREQ_OPTIONS.indexOf(hz) < 0) return
    const pend = this._pendingFreq
    this._pendingFreq = null
    this.setData({
      freqModal: false, freqHz: hz, freqLabel: '1 秒 ' + hz + ' 次'
    }, () => { if (pend) this.beginMode(pend.i, pend.m, hz, pend.switching) })
  },
  onFreqCancel() {
    this._pendingFreq = null
    this.setData({ freqModal: false })
    wx.showToast({
      title: this.data.freqSwitching ? '未选择档位，保持当前段' : '未选择档位，未开始记录',
      icon: 'none', duration: 2000
    })
  },
  onFreqNoop() {},   // 拦住弹窗内容区的点击冒泡，避免误关

  beginMode(i, m, hz, switching) {
    if (switching) { this.switchSampleSegment(i, m, hz); return }
    const judge = shouldJudge(this.data.sampleMode, m.key)
    const purpose = this.data.sampleMode ? 'sample' : (m.key === 'sing' ? 'sing' : 'monitor')
    this.setData({
      modeIdx: i, modeKey: m.key, modeLabel: m.label, modeDesc: m.desc,
      judgeOn: judge, purpose,
      freqHz: hz, freqLabel: hz ? '1 秒 ' + hz + ' 次' : '',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '',
      baselineInfo: ''
    }, () => this.startTrial(m, judge, hz))
  },

  /* 段日志文案：让用户肉眼确认「切换被记下了」 */
  segLogText() {
    if (!this._segLog.length) return ''
    return '本次 ' + this._segLog.length + ' 段：' +
      this._segLog.map(s => '[' + s.id + '] ' + s.label).join(' → ')
  },

  /* 采样中开新段：波形接着画，只是后续帧换一组标签 */
  switchSampleSegment(i, m, hz) {
    const last = this._frames.length ? this._frames[this._frames.length - 1] : null
    this._segId++
    this._segStartT = last ? last.t : 0
    // 若还没收到任何帧（点开就立刻切），让下一帧来补段起点
    this._segStartPending = !last
    const label = m.label + (hz ? '·1秒' + hz + '次' : '')
    this._segLog.push({ id: this._segId, mode: m.key, label, hz: hz || 0, t0: this._segStartT })
    this.setData({
      modeIdx: i, modeKey: m.key, modeLabel: m.label, modeDesc: m.desc,
      judgeOn: false, purpose: 'sample',
      freqHz: hz || 0, freqLabel: hz ? '1 秒 ' + hz + ' 次' : '',
      segId: this._segId, segLog: this._segLog.slice(), segLogText: this.segLogText(),
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '', baselineInfo: '',
      stepHint: '采样中 · 已标记为第 ' + this._segId + ' 段「' + label +
                '」· 可随时点别的模式继续开新段，全部结束后一次导出即可'
    })
    wx.showToast({ title: '已标记第 ' + this._segId + ' 段：' + label, icon: 'none', duration: 2000 })
  },
  /* ---------- 单点系数校正：换 ADC 后读数恒 0 时用一次 ---------- */
  onFixWeight(e) { this.setData({ fixKg: e.detail.value }) },
  applyBFix() {
    if (!this.data.connected) { wx.showToast({ title: '先连接腰带', icon: 'none' }); return }
    if (this._TARE0 === null) { wx.showToast({ title: '先平放桌面点「归零」', icon: 'none', duration: 2500 }); return }
    if (this.data.recording || this.data.calibrating) { wx.showToast({ title: '先结束当前记录', icon: 'none' }); return }
    const kg = Number(this.data.fixKg)
    if (!isFinite(kg) || kg <= 0 || kg > 10) { wx.showToast({ title: '已知力填 0~10 kg', icon: 'none' }); return }
    const w = this._stableWin()
    if (!w) { wx.showToast({ title: '保持静止 1~2 秒再校正', icon: 'none', duration: 2500 }); return }
    const rs = w.rs
    const swing = Math.max.apply(null, rs) - Math.min.apply(null, rs)
    const dR = w.medR - this._TARE0
    if (Math.abs(dR) < 100) { wx.showToast({ title: 'ΔR 太小：确认确实施加了已知力', icon: 'none', duration: 3000 }); return }
    if (swing > Math.abs(dR) * 0.10) { wx.showToast({ title: '读数还在晃，保持静止再点', icon: 'none', duration: 2500 }); return }
    const bf = Math.abs(dR) / kg
    if (!isFinite(bf) || bf <= 0) { wx.showToast({ title: '校正失败，重来一次', icon: 'none' }); return }
    this._bFix = bf
    this._b = bf
    this._signFix = dR >= 0 ? 1 : -1
    wx.setStorageSync(BFIX_KEY, bf)
    wx.setStorageSync(SIGN_KEY, this._signFix)
    // 旧 b 下冻结的零点作废，避免残留错误基线
    this._R0 = null; this._shortBuf = []; this._shortHead = 0; this._frames = []; sgReset()
    this.setData({
      phase: 2, slope: bf.toFixed(1), bSrc: '本地校正', diagTip: '',
      signTxt: this._signFix < 0 ? '−' : '+',
      stepHint: '系数已校正 ✅ 保持静止 → 点「就绪」即归零',
      baseline: '--', judged: false, verdict: '', verdictTitle: '', verdictDetail: ''
    })
    wx.showToast({ title: 'b=' + Math.round(bf) + ' 已生效', icon: 'success', duration: 2500 })
  },
  clearBFix() {
    this._bFix = 0; this._signFix = 1; this._bFixWarned = false
    wx.removeStorageSync(BFIX_KEY); wx.removeStorageSync(SIGN_KEY)
    this._b = 0; this._R0 = null; this._TARE0 = null; this._shortBuf = []; this._shortHead = 0; this._frames = []; sgReset()
    this.setData({
      phase: this.data.connected ? 1 : 0, bSrc: '固件', signTxt: '+', slope: '--',
      baseline: '--', tareText: '--', absForce: '--', absOk: false, absHint: '',
      currentForce: '0', deltaR: '--', diagTip: ''
    })
    wx.showToast({ title: '已恢复固件系数', icon: 'none' })
  },

  /* v22：允许输入中间态为空，否则一删到空就被回填预设值、根本改不了内容。
     空白只在「入库/导出」时兜底（见 ingestPoint 与 exportExcel），不影响判定。 */
  onSubject(e) { this.setData({ subject: e.detail.value }) },
  onTrial(e) { this.setData({ trial: e.detail.value }) },

  /* ---------- 个体校准（可选，不打断主流程） ---------- */
  toggleCalib() {
    if (!this.data.connected || this.data.phase < 3) {
      wx.showToast({ title: '先完成归零 → 就绪', icon: 'none', duration: 2500 }); return
    }
    if (this.data.calibrating) {
      const r = calibrateAmp(this._frames, this._ampRef)
      this._ampRef = r.ampRef
      this.setData({
        calibrating: false, ampRef: this.fmtVal(this._ampRef), calCycles: r.cycles,
        stepHint: '校准完成 ✅ 选一个模式即开始（校准只影响个体幅值基准，可跳过）'
      })
      this.syncYAxis(); this.drawChart()
      this.stopChartLoop()
      wx.showToast({ title: r.cycles ? '校准完成' : '没读到静息呼吸，请重做', icon: 'none' })
      return
    }
    if (this.data.recording || this.data.segEnded) { wx.showToast({ title: this.data.segEnded ? '本段已结束，请先清空本段' : '先结束当前记录', icon: 'none' }); return }
    this._frames = []; this._peak = -Infinity; this._sum = 0; this._count = 0; sgReset()
    this._tOrigin = 0
    this.setData({ calibrating: true, stepHint: '可选：做 3 次自然静息呼吸，做完点「完成校准」（也可跳过）' })
    this.startChartLoop()
  },

  /* ---------- 开始 / 停止记录 ---------- */
  /* R0 在「就绪」时已冻结，这里不再重设，连做多关基线一致 */
  startTrial(m, judge, hz) {
    /* ★ v91 开新段前把暂停记账与结束态清零（正常由 clearData 进入，这里兜底） */
    this._pauseSkipT = 0; this._pauseLastDevT = null; this._pauseActive = false
    this._pauseResumePending = false; this._pauseAtWall = 0
    /* ★ v90 新一段腰带时间轴从 0 起，旧冻结轨迹必须清掉，避免串段重影 */
    if (this._pitch && (this._pitch.on || this.data.pitchFrozen)) this._pitchStop()
    this._frames = []; sgReset(); this._lastLongHint = 0; this._confirmUntil = 0
    this._idleActRef = 0    // v31：重置后活动参考从 0 重新长
    this._idleHadAct = false // v31：重置后不认「之前做过动作」，静息段不误标红
    this._idleB0 = null      // v31：重置后重新取本遍起始放松基线
    this._peak = -Infinity; this._sum = 0; this._count = 0
    this._autoFollow = true; this._winT0 = 0
    this._recStartWall = Date.now()
    this._analysis = null
    this._hzMark = Date.now(); this._hzCount = 0
    // 第 1 段：段起点用第一帧的 t（startTrial 时还没帧，用显式布尔等第一帧补齐）
    this._segId = 1
    this._segStartT = 0
    this._segStartPending = true
    this._tOrigin = 0          // 旧 2/3/4 通道格式兼容用；打包版时间轴靠 _tAccum，不依赖它
    const label = m.label + (hz ? '·1秒' + hz + '次' : '')
    this._segLog = [{ id: 1, mode: m.key, label, hz: hz || 0, t0: 0 }]
    const suffix = hz ? '（目标 ' + hz + ' 次/秒，已写入 CSV target_hz 列）' : ''
    const tip = !judge
      ? (this.data.sampleMode
          ? '采样中 · 第 1 段「' + label + '」已标记；做下一个模式时直接点别的卡片，会开新段不中断，最后一份 CSV 全带模式标签'
          : '歌唱状态 · 只画曲线，不判定对错')
      : ('监测中：' + label + ' · 不标准的段会实时标橙/红' + suffix)
    this.setData({
      recording: true, paused: false, segEnded: false,
      frameCount: 0, peak: '0', average: '0', recSec: '0',
      canvasW: Math.max(this._viewW, 320), scrollLeft: 0,
      followHint: '自动跟随最新 · 视窗 ' + (this.data.spanSec || DEFAULT_SPAN) + 's',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '',
      baselineInfo: '', stepHint: tip,
      segId: 1, segLog: this._segLog.slice(), segLogText: this.segLogText()
    }, () => {
      this.resizeAndDraw(); this.syncYAxis(); this.startChartLoop()
      /* ★ v78 选中「歌唱状态」即自动开话筒，音高曲线实时叠加 */
      if (m.key === 'sing' && !this.data.sampleMode) this._pitchStart()
    })
  },
  /* ══════════════════ PAUSE_RESUME_BEGIN (v91) ══════════════════
     ★ 「暂停记录」：本段仍在（recording=true），但停图表循环、不入库、停音高话筒，
       音高轨迹按 v90 冻结保留；再点一次「继续记录」从原处接着录，不新建段。
       暂停段不进 _frames（见 ingestPoint 的 _pauseSkipT），故波形/判定/CSV 连续。 */
  toggleRecord() {
    if (this.data.segEnded) {
      wx.showToast({ title: '本段已结束，请先点「清空本段」', icon: 'none', duration: 2500 }); return
    }
    if (!this.data.recording) {
      wx.showToast({ title: '先点上方任一模式开始', icon: 'none', duration: 2500 }); return
    }
    if (!this.data.paused) {
      /* → 暂停 */
      this._pitch.pauseHadPitch = !!(this._pitch && this._pitch.on)
      this._pitchFreeze('pause')
      this.stopChartLoop()
      this._pauseActive = true
      this._pauseResumePending = false
      this._pauseAtWall = Date.now()
      this.setData({
        paused: true,
        stepHint: '记录已暂停 · 点「继续记录」恢复，或点「结束本段」收尾'
      })
      wx.showToast({ title: '记录已暂停（R0 保留）', icon: 'success' })
      return
    }
    /* → 继续：恢复入库、图表循环与音高话筒，旧轨迹不清 */
    const hadPitch = !!(this._pitch && (this._pitch.pauseHadPitch || this.data.pitchFrozen || this._pitch.pts.length))
    if (this._pitch) this._pitch.pauseHadPitch = false
    this._pauseActive = false
    this._pauseResumePending = true
    if (this._pauseAtWall) { this._recStartWall += Date.now() - this._pauseAtWall; this._pauseAtWall = 0 }
    this.setData({
      paused: false,
      stepHint: '记录已继续 · 点「暂停记录」可再暂停，或点「结束本段」收尾'
    }, () => { this.startChartLoop(); this.syncYAxis(); this.drawChart() })
    if (hadPitch) this._pitchResume()
    wx.showToast({ title: '继续记录', icon: 'success' })
  },
  /* PAUSE_RESUME_END (v91) */

  finishTrial() {
    if (this.data.segEnded) {
      wx.showToast({ title: '本段已结束，请先点「清空本段」', icon: 'none', duration: 2500 }); return
    }
    this._pitchFreeze('finish') /* ★ v90 结束本关仍保留音高轨迹，直到清空或重新初始化 */
    if (!this._frames.length) { wx.showToast({ title: '没有记录数据', icon: 'none' }); return }
    /* ★ v91 结束 = 终止：不再入库、不再能继续，必须先「清空本段」才能开新记录 */
    this._pauseActive = false; this._pauseResumePending = false; this._pauseLastDevT = null
    this.stopChartLoop()
    this.setData({ recording: false, paused: false, segEnded: true })
    // v17：判定模式保留已锁定的黄/红（只升不降）；纯记录模式才清空旧染色
    if (!this.data.judgeOn) {
      this._frames.forEach(f => { f.mark = ''; f.markWhy = ''; f.phase = '' })
    }

    /* 采样模式 / 歌唱状态：纯记录，不判定；歌唱状态单独标出一次突发塌陷 */
    if (!this.data.judgeOn) {
      if (!this.data.sampleMode && this.data.modeKey === 'sing') {
        const ac = analyze(this._frames, 'sing', this._ampRef, TH, 0)
        ac.frameMarks.forEach((c, i) => {
          if (this._frames[i] && c) {
            this._frames[i].mark = c
            this._frames[i].markWhy = ac.frameWhy[i] || ''
          }
        })
      }
      const sample = this.data.sampleMode
      let info = ''
      if (sample) {
        // 多段采样：按 seg_id 拆开，各自用自己的 mode 提特征，绝不混在一起
        const groups = {}
        const fallbackMode = this.data.modeKey
        this._frames.forEach(f => {
          // 兜底：外部导入 / 老版本帧没打标签时，按当前模式归到段 1，别把基准丢了
          const k = f.segId || 1
          if (!groups[k]) groups[k] = { mode: f.mode || fallbackMode, frames: [] }
          groups[k].frames.push(f)
        })
        const written = []
        Object.keys(groups).forEach(k => {
          const g = groups[k]
          const md = MODES[g.mode]
          if (!md || !md.judge || g.frames.length < 20) return  // 歌唱段跳过
          // 采样按段分组：目标档位取该段第一帧固化的 targetHz（多段各档不同也不会串）
          const a0 = analyze(g.frames, g.mode, this._ampRef, TH, g.frames[0].targetHz || 0)
          const feats = featuresOfCycles(a0)
          if (!feats.length) return
          this._baseline = mergeBaseline(this._baseline || {}, g.mode, feats)
          written.push('[' + k + '] ' + md.label + ' ' + feats.length + ' 周期')
        })
        info = written.length
          ? '已按段写入本地基准：' + written.join(' / ')
          : '本次没有可写入基准的判定段（歌唱段或帧数不足）'
      }
      this._analysis = null
      this.setData({
        verdict: '', verdictTitle: '', verdictDetail: '',
        judged: false, segList: [], segSummary: '', previewHint: '',
        baselineInfo: info,
        segLogText: this.segLogText(),
        stepHint: (sample
          ? '本段已结束 · 点「导出 CSV」一份表已按段标好模式；要再录请先「清空本段」'
          : '本段已结束 · 只记录曲线未判定；要再录请先「清空本段」')
      }, () => this.drawChart())
      return
    }

    /* 录制无上限后，结束判定只跑最近 ANALYSIS_WIN 帧（≈150 秒）的窗口，
       避免录很久后一次 analyze 遍历几十万帧卡死；窗口外的帧原样保留在 _frames 与 CSV。 */
    const aOff = Math.max(0, this._frames.length - ANALYSIS_WIN)
    const aWin = this._frames.slice(aOff)
    const a = analyze(aWin, this.data.modeKey, this._ampRef, TH, this.data.freqHz)
    this._analysis = a
    const map = {
      pass:  { t: '✅ 通过', c: 'ok' },
      err_A: { t: '⚠️ 动作没做出来', c: 'warn' },
      err_B: { t: '⚠️ 做错了方向', c: 'warn' },
      retry: { t: '↻ 请重做 / 信号不足', c: 'mute' }
    }
    const m = map[a.verdict] || map.retry
    const extra = ' · 实测 ' + a.hz.toFixed(1) + 'Hz · ' + a.cycles.length + ' 个周期' +
      (a.multiTurn ? ' · ' + a.turnCount + ' 次方向反转' : '') +
      (a.idleN ? ' · ' + a.idleSec.toFixed(0) + ' 秒未在做动作（已标红）' : '')

    // 把 phase / 染色 / 原因写到每一帧：绘图按 mark 分色，CSV 按 mark 导出
    a.phases.forEach((p, i) => {
      const f = this._frames[aOff + i]
      if (!f) return
      f.phase = p || ''
      const c = a.frameMarks[i] || ''
      if (rankMark(c) > rankMark(f.mark)) { f.mark = c; f.markWhy = a.frameWhy[i] || '' }
    })

    /* v28 一致性兜底：结果卡说「做错了」时曲线不能还全绿。
       整段 verdict 由趋势中位数给出、逐段染色由同源判据给出，正常情形本就同步；
       但提前返回 / 边界样本可能出现「verdict 非 pass 却没有任何 warn/bad 帧」。
       这里只补一个最低限度的提示色，绝不改判定结论；只升不降仍然成立
       （warn/bad 的 rank 高于 pass 与 ''）。 */
    const anyMarked = a.frameMarks.some(c => c === 'warn' || c === 'bad')
    if (!anyMarked && a.verdict !== 'pass' && a.verdict !== 'free') {
      const c = a.verdict === 'err_B' ? 'bad' : 'warn'
      a.frameMarks.forEach((_, i) => {
        const f = this._frames[aOff + i]
        if (f && rankMark(c) > rankMark(f.mark)) { f.mark = c; f.markWhy = a.detail || '' }
      })
    }

    // 异常段列表：analyze 内 t 已归一到窗口起点，加回绝对时间供视窗定位
    const tOff = aWin.length ? aWin[0].t : 0
    const list = a.segList.map(s => ({
      n: s.n, part: s.part, color: s.color, why: s.why,
      label: '第 ' + s.n + ' 次 · ' + s.part + '段',
      t0: s.t0 + tOff,
      x: Math.round(this.PAD_L + ((s.t0 + tOff) / 1000) * this.pxPerSec())
    }))

    const dev = baselineDeviation(this._baseline || {}, this.data.modeKey, a)
    const baseInfo = dev
      ? ('本地基准偏差 ' + dev.pct + '%（' + dev.n + ' 段样本 · 仅供参考，不参与判定）')
      : '尚无本地基准：先勾「采样模式」录几遍标准动作，或直接用实测定标阈值'

    this.setData({
      verdict: a.verdict, verdictTitle: m.t, verdictDetail: (a.detail || '') + extra,
      verdictClass: m.c, judged: true,
      segList: list, segSummary: a.segSummary, previewHint: '',
      baselineInfo: baseInfo,
      stepHint: '判定完成 · 曲线已按段染色，点下方条目可跳到那一段；要再录请先「清空本段」'
    }, () => this.drawChart())
    console.log('[判定]', this.data.modeLabel, a.verdict, a.detail, 'hz=', a.hz,
                'cycles=', a.cycles.length, 'marks=', a.segList.length)
  },

  /* 点异常段条目 → 把视窗中心移到那段（不再靠 scrollLeft 定位） */
  onSegTap(e) {
    const t = Number(e.currentTarget.dataset.t)
    if (!isFinite(t)) return
    this._autoFollow = false
    this._winT0 = t - this.spanMs() / 2
    this.setData({
      scrollLeft: 0,
      followHint: '回看该段（点「跳到最新」恢复）'
    }, () => this.drawChart())
  },

  /* 只清本段记录：归零/就绪状态与 R0 都保留，方便连做多关 */
  clearData() {
    this.stopChartLoop()
    /* ★ v91 清空本段 = 解除结束态、清暂停记账、连冻结的音高轨迹一起彻底清场 */
    this._pitchStop()
    this._pauseSkipT = 0; this._pauseLastDevT = null; this._pauseActive = false
    this._pauseResumePending = false; this._pauseAtWall = 0
    this._frames = []; sgReset()
    this._peak = -Infinity; this._sum = 0; this._count = 0
    this._autoFollow = true; this._analysis = null; this._winT0 = 0
    this._confirmUntil = 0
    this._segId = 0; this._segStartT = 0; this._segLog = []
    this._segStartPending = false; this._tOrigin = 0
    this.setData({
      recording: false, calibrating: false, paused: false, segEnded: false,
      frameCount: 0, recSec: '0', freqHz: 0, freqLabel: '', freqModal: false,
      peak: '0', average: '0',
      canvasW: Math.max(this._viewW, 320), scrollLeft: 0,
      followHint: '自动跟随最新 · 视窗 ' + (this.data.spanSec || DEFAULT_SPAN) + 's',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '', baselineInfo: '',
      segId: 0, segLog: [], segLogText: '',
      stepHint: this.data.phase >= 3
        ? '本段已清空 · 再点任一模式即可开始下一关（基线保持）'
        : this.data.stepHint
    }, () => this.resizeAndDraw())
    wx.showToast({ title: '本段已清空', icon: 'success' })
  },

  clearBaseline() {
    this._baseline = {}
    try { wx.removeStorageSync(BASE_KEY) } catch (e) {}
    this.setData({ baselineInfo: '本地基准已清除' })
    wx.showToast({ title: '本地基准已清除', icon: 'success' })
  },

  /* ---------- CSV（全量原始帧 + 逐帧标签） ----------
     每一帧自带 mode / subject / trial / purpose / seg_id / seg_start_ms / seg_t_s，
     多段采样导出一份表即可按 seg_id + mode 分组，不用手动拆文件。
     每段第一帧的 note 写 SEG_START，切换点在表里一眼可见。 */
  exportExcel() {
    const recs = this._frames
    if (!recs || !recs.length) { wx.showToast({ title: '无记录数据：先点模式开始', icon: 'none', duration: 3000 }); return }
    wx.showLoading({ title: '生成 CSV', mask: true })
    const cal = this.isCal()
    const a = this._analysis
    const verdict = a ? a.verdict : ''
    const detail = (a ? a.detail.replace(/[, \n]/g, ' ') : '')

    const head = [
      't_ms', 'wall_ms', 'F_raw', 'F_dR', 'F_' + (cal ? 'kg' : 'counts'),
      'mode', 'target_hz', 'subject', 'trial', 'valid', 'purpose',
      'seg_id', 'seg_start_ms', 'seg_t_s',
      'phase', 'mark', 'mark_why', 'note'
    ].join(',') + '\n'

    // 每段第一帧的行号，用于写 SEG_START 事件
    const firstOfSeg = {}
    recs.forEach((r, i) => {
      const k = r.segId || 0
      if (firstOfSeg[k] === undefined) firstOfSeg[k] = i
    })

    // 数组 join：录制无上限后行数可能很大，字符串 += 会反复拷贝
    const rows = [head]
    recs.forEach((r, i) => {
      const segId = r.segId || 0
      const isStart = firstOfSeg[segId] === i
      const hz = r.targetHz || 0
      const note = (isStart
        ? 'SEG_START mode=' + (r.mode || '') + ' | target_hz=' + hz + ' | ' : '') + detail
      rows.push([
        Math.round(r.t), r.w, Math.round(r.R),
        Math.round(r.dR !== undefined ? r.dR : (r.R - (this._R0 || 0))), r.kg.toFixed(4),
        r.mode || this.data.modeKey || '',
        hz,
        r.subject || this.data.subject || 'S1',
        r.trial || this.data.trial || 1,
        verdict,
        r.purpose || this.data.purpose || '',
        segId,
        Math.round(r.segStartT || 0),
        (r.segT || 0).toFixed(3),
        r.phase || '', r.mark || '',
        (r.markWhy || '').replace(/[, \n]/g, ' '),
        note.replace(/[, \n]/g, ' ')
      ].join(',') + '\n')
    })
    const csv = rows.join('')
    const fs = wx.getFileSystemManager()
    const nSeg = this._segLog.length || 1
    // 单段急吸急呼把目标档位写进文件名，多段表则靠 CSV 内 target_hz 列区分
    const modePart = nSeg > 1 ? nSeg + 'seg'
      : (this.data.modeKey || 'raw') + (this.data.freqHz ? '_f' + this.data.freqHz : '')
    // subject 是用户自由输入，含 / 空格 中文会让 filePath 非法 → writeFile 直接失败
    const sub = String(this.data.subject || 'S1').replace(/[^A-Za-z0-9_-]/g, '') || 'S1'
    const fn = 'KSST_' + (this.data.purpose || 'raw') + '_' + modePart + '_' +
               sub + '_t' + (this.data.trial || 1) + '_' + (verdict || 'raw') + '.csv'
    const filePath = wx.env.USER_DATA_PATH + '/' + fn
    fs.writeFile({
      filePath, data: '\ufeff' + csv, encoding: 'utf8',
      success: () => {
        wx.hideLoading()
        console.log('导出成功', recs.length, '行', nSeg, '段  R0=', this._R0,
                    ' b=', this._b, ' ampRef=', this._ampRef,
                    ' 段=', this._segLog.map(s => s.id + ':' + s.mode).join(' | '))
        // 微信 openDocument 的 fileType 官方只列 doc/docx/xls/xlsx/ppt/pptx/pdf，
        // 传 csv 可能直接 fail；按扩展名打开，失败再回退到转发文件。
        wx.openDocument({
          filePath, showMenu: true,
          fail: () => {
            try {
              if (wx.shareFileMessage) wx.shareFileMessage({ filePath, fileName: fn })
              else wx.showToast({ title: '已导出，请用右上角转发文件', icon: 'none', duration: 3000 })
            } catch (e) {
              wx.showToast({ title: '已导出，请用右上角转发文件', icon: 'none', duration: 3000 })
            }
          }
        })
      },
      fail: (e) => { wx.hideLoading(); console.log('writeFile fail', e); wx.showToast({ title: '导出失败', icon: 'none' }) }
    })
  },

  disconnect() {
    this.stopChartLoop()
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null }
    if (this._scanPoll) { clearInterval(this._scanPoll); this._scanPoll = null }
    if (this._scanRetry) { clearTimeout(this._scanRetry); this._scanRetry = null }
    if (this.data.deviceId) wx.closeBLEConnection({ deviceId: this.data.deviceId })
    wx.stopBluetoothDevicesDiscovery()
    /* closeBluetoothAdapter 会清掉已注册的蓝牙监听；不显式 off + 复位标志的话，
       下次点「连接腰带」时 _foundOn/_listenerOn 仍为 true，不会重新注册回调，
       于是扫描在跑却永远收不到设备 —— 表现为「断开一次后就再也连不上」。 */
    try {
      if (wx.offBluetoothDeviceFound) wx.offBluetoothDeviceFound()
      if (wx.offBLECharacteristicValueChange) wx.offBLECharacteristicValueChange()
      if (wx.offBLEConnectionStateChange) wx.offBLEConnectionStateChange()
    } catch (e) {}
    this._foundOn = false; this._listenerOn = false
    this._connecting = false; this._charIsData = undefined
    if (typeof wx.offBLEMTUChange === 'function') { try { wx.offBLEMTUChange() } catch (e) {} }
    wx.closeBluetoothAdapter()
    this._R0 = null; this._TARE0 = null; this._shortBuf = []; this._shortHead = 0
    this._tOrigin = 0; this._pktSeq = 0; this._segStartPending = false
    this._wall0 = 0; this._tAcc0 = 0; this._tAccum = 0; this._lagMs = 0; this._lagSkip = 0; this._lagHint = ''; this._cfgSeen = false
    this._ageWall0 = 0; this._ageSeq0 = 0; this._ageMs = 0;
    this._dropLeft = CATCHUP_MAX_DROP; this._dropTotal = 0; this._dropHealthy = 0;
    this._ageHist = []; this._ageSlopeMs = 0; this._ageGrowing = false;
    this._baseCache = 0; this._baseCacheT = 0
    this.resetDiag()
    this._sampleDtMs = SAMPLE_DT_MS; this._packDtMs = PACK_DT_MS; this._expectHz = EFF_HZ
    this._batchMs = BATCH_MS; this._batchSeq = -1
    this._bigSeen = false; this._mtuHint = ''; this._lostBatches = 0; sgReset()
    this._nearby = []; this._hzVal = 0; this._hzCount = 0
    this._pendingFreq = null
    this.setData({
      connected: false, phase: 0, recording: false, calibrating: false, deviceId: '',
      freqModal: false, freqHz: 0, freqLabel: '',
      currentForce: '0', frameHz: '0.0', lagHint: '', mtuHint: '', perfHint: '', sgHint: '', absForce: '--', baseline: '--', tareText: '--',
      absOk: false, absHint: '', nearby: [], scanMsg: '',
      modeIdx: -1, modeKey: '', modeLabel: '未选择', judgeOn: false,
      segId: 0, segLog: [], segLogText: '',
      stepHint: '第 1 步：点「连接腰带」（当前显示 kg）'
    })
  },

  /* ═══════════════════ v34 唱法判定 ═══════════════════ */

  onVoiceTap() {
    this._pitchStop()   /* ★ v78 打开唱法判定弹窗先让出话筒 */
    if (this._vp.stage === 'rec') { wx.showToast({ title: '先结束声音指纹采集', icon: 'none' }); return }
    if (this._voice.stage === 'cal' || this._voice.stage === 'sing') {
      wx.showToast({ title: '录音中，先结束本句', icon: 'none' }); return
    }
    this.setData({ voiceModal: true })
  },
  onVoiceNoop() {},
  onVoiceCancel() { this.setData({ voiceModal: false }) },

  /* 选完唱法 → 自动进入 3 秒校准（数一二三，每下顶一下肚子）→ 自动对齐 → 自动开录 */
  onVoiceChoose(e) {
    const key = e.currentTarget.dataset.k
    const vt = VOICE_TYPES.filter(v => v.key === key)[0]
    if (!vt) return
    this._voice.type = vt
    this._voice.lagMs = 0; this._voice.conf = ''
    this._voice.frames = []; this._voice.issues = []; this._voice.cursor = 0
    this.setData({
      voiceModal: false, voiceTypeLabel: vt.label, voiceSpecOn: false,
      voiceIssues: [], voiceSummary: '', voiceTendencyText: '', voiceAlignText: '',
      voiceDebug: true, voiceDevIssues: [], voiceDevBars: []
    })
    this._voice.beltStart = this._frames.length
    this._startAudio('cal')
  },

  /* ★ v36：wx.getRecorderManager() 是全局单例，唱法判定与指纹采集共用同一个，
     回调按 _vp.stage 分流，不会互相覆盖。 */
  /* ★ v38：录音前的授权预检。
     scope.record 是【用户授权】，不是 app.json 声明：已拒绝过不会弹窗，直接 fail，
     必须引导 wx.openSetting。把它放在按钮点击链路里，start 之前。 */
  _ensureRecordAuth(done) {
    if (!wx.getSetting || !wx.authorize) { done(); return }
    wx.getSetting({
      success: res => {
        const st = res.authSetting && res.authSetting['scope.record']
        if (st === true) { done(); return }
        wx.authorize({ scope: 'scope.record',
          success: () => done(),
          fail: e => this._recordAuthFail(e) })
      },
      fail: () => done()   // 拿不到设置就继续，让 start 自己报真实错
    })
  },

  /* 授权失败 / 录音 onError 统一分流：给真实 errMsg 和可执行指引，不再误导成「没声明」 */
  _authAdvice(msg) {
    const m = String(msg || '').toLowerCase()
    if (m.indexOf('privacy') >= 0 || m.indexOf('privacy agreement') >= 0 ||
        m.indexOf('privacyagreement') >= 0 || m.indexOf('隐私') >= 0) {
      return '⚠ 小程序后台《用户隐私保护指引》第一条未声明「访问你的麦克风」。' +
        '去 mp 后台 → 设置 → 服务内容与声明 → 用户隐私保护指引，补上麦克风并等审核通过后重试。' +
        '\n原始错误：' + msg
    }
    if (m.indexOf('auth deny') >= 0 || m.indexOf('authdenied') >= 0 ||
        m.indexOf('authorize:fail') >= 0 || m.indexOf('permission denied') >= 0) {
      return '⚠ 麦克风权限被拒绝。点「去开启麦克风权限」在设置页打开，或到手机系统设置里给微信开麦克风。' +
        '\n原始错误：' + msg
    }
    if (m.indexOf('stop record fail') >= 0 || m.indexOf('interruption') >= 0) {
      return '⚠ 录音被中断（微信语音/视频通话会打断录音，或未 start 就 stop）。关掉通话后重来。' +
        '\n原始错误：' + msg
    }
    return '⚠ 录音失败：' + (msg || '未知错误') +
      '。若提示权限相关，点「去开启麦克风权限」；也可清缓存后重编译。'
  },

  _recordAuthFail(e) {
    /* ★ v75 授权/录音 onError 时若正处于基准采样，红态必须回白 */
    if (this._vp && this._vp.baseCaptureKey != null) {
      this._vp.baseCaptureKey = null; this._vp.baseMode = null
      this._vp.baseStartConfirmed = false
      this._vpBaseChips(); this.setData({ vpBaseModeText: '' })
    }
    const msg = (e && (e.errMsg || e.message)) || '未知错误'
    const txt = this._authAdvice(msg)
    /* 隐私指引缺失是 mp 后台配置问题，设置页开权限解决不了，不给该按钮 */
    const isPrivacy = /privacy|隐私/i.test(msg)
    const need = !isPrivacy && /auth deny|authorize:fail|permission denied/i.test(msg)
    if (this._vp.stage === 'rec') {
      this._vp.stage = 'idle'; this._vp.busy = false
      this.setData({ vpStage: 'idle', vpBusy: false, vpNeedAuth: need, vpHint: txt })
    } else if (this._voice.stage === 'cal' || this._voice.stage === 'sing') {
      this._voice.stage = 'idle'
      this.setData({ voiceStage: 'idle', voiceNeedAuth: need, voiceHint: txt })
    } else if (this._pitch.on) {
      this._pitchStop()
      this.setData({ pitchHint: txt, pitchNeedAuth: need })
    } else {
      wx.showModal({ title: '录音权限', content: txt, showCancel: false })
    }
  },

  /* 设置页回来后不自动重录，提示用户再点一次，避免异步上下文里再次丢授权 */
  onOpenRecordSetting() {
    wx.openSetting({
      success: res => {
        const on = res.authSetting && res.authSetting['scope.record']
        wx.showToast({ title: on ? '已开启，请再点一次录制' : '还没开启麦克风权限', icon: 'none' })
        this.setData({ vpNeedAuth: !on, voiceNeedAuth: !on,
          vpHint: on ? '✅ 已开启麦克风权限，请再点一次录制' : this.data.vpHint,
          voiceHint: on ? '✅ 已开启麦克风权限，请再点一次录制' : this.data.voiceHint })
      },
      fail: () => wx.showToast({ title: '打开设置失败', icon: 'none' })
    })
  },

  /* ══════════════════ PITCH_CONTINUOUS_BEGIN (v92) ══════════════════
     ★ 真因：RecorderManager.start 的 duration 默认 60000ms（最大值 600000ms），
       到点平台自动 stop 并触发 onStop。v78~v91 的 _recOpts() 没传 duration，
       且 rec.onStop 是空实现，于是开唱 60 秒后 onFrameRecorded 不再来，
       P.on 仍为 true、DSP 时钟还在跑，但再也没有新音高点 → 「曲线自己断掉」。
     ★ 修法两层：
       1) 音高专用选项显式传 duration: 600000（平台最大，把重启频率降到 10 分钟一次）
       2) onStop 回调里，只要仍处于音高录制态就自动续录，直到手动暂停/结束/清空。
          续录不重置 ring / evalN / t0 / carry / 高通状态，音频样本累计时钟连续，
          pts 时间轴不回退，中间几十毫秒空档由 coalesce 的保持点补上，不写假断点。
     ★ 全局唯一 RecorderManager 的 onStop 是所有链路共用的：只有
       P.on && P.recGen === P.gen && !paused && !segEnded 才续录，
       _pitchStop / _pitchFreeze / _pitchResume 都会 ++P.gen，双重作废。 */
  _pitchRecOpts() {
    return Object.assign({}, this._recOpts(), { duration: 600000 })
  },
  _onRecStop() {
    const P = this._pitch
    if (!P || !P.on) return
    if (P.recGen !== P.gen || this.data.paused || this.data.segEnded) return
    const now = Date.now()
    /* 防抖：start 立刻失败又触发 onStop 会形成死循环，800ms 内二次到点就停掉并提示 */
    if (P.restartAt && now - P.restartAt < 800) {
      this._pitchStop()
      this.setData({ pitchHint: '音高录制连续重启失败，已停止；可再点「开启音高」' })
      return
    }
    P.restartAt = now; P.restarts++
    const gen = P.gen
    const tryStart = () => {
      if (!this._pitch || !P.on || P.gen !== gen || P.recGen !== gen) return false
      try { this._ensureRecorder().start(this._pitchRecOpts()); return true }
      catch (e) { return false }
    }
    if (tryStart()) return
    /* 个别机型在 onStop 回调内同步 start 会失败：下一事件循环再试一次，
       两次都失败才收尾，避免一次偶发异常就把曲线停掉。 */
    setTimeout(() => {
      if (!this._pitch || !P.on || P.gen !== gen || P.recGen !== gen) return
      if (!tryStart()) this._pitchStop()
    }, 30)
  },
  /* PITCH_CONTINUOUS_END (v92) */

  _ensureRecorder() {
    const V = this._voice
    if (V.rec) return V.rec
    const rec = wx.getRecorderManager()
    rec.onStart(() => {})
    rec.onFrameRecorded(r => {
      if (!(r.frameBuffer && r.frameBuffer.byteLength)) return
      /* ★ v78 即时音高：pitch 开时帧归它，绝不落进 vp/voice 的 chunks（互斥） */
      if (this._pitch && this._pitch.on) { this._pitchFeed(r.frameBuffer); return }
      /* ★ v64：校准段是同一次内录的前 3 秒，chunk 归 vp，不与既有链路混 */
      if (this._vp.stage === 'rec' || this._vp.stage === 'cal') this._vp.chunks.push(r.frameBuffer)
      else V.chunks.push(r.frameBuffer)
    })
    rec.onStop(() => this._onRecStop())
    rec.onError(e => this._recordAuthFail(e))
    V.rec = rec
    return rec
  },

  _startAudio(stage) {
    const V = this._voice
    this._ensureRecordAuth(() => {
      V.stage = stage; V.chunks = []
      const rec = this._ensureRecorder()
      this._pitchStop()   /* ★ v78 唱法判定链路启动前先让出话筒 */
      rec.start(this._recOpts())
      if (stage === 'cal') {
        this.setData({ voiceStage: 'cal', voiceHint: '校准：数「一、二、三」，每下顶一下肚子（3 秒）',
          voiceAlignText: '', voiceNeedAuth: false })
        if (V.timer) clearTimeout(V.timer)
        V.timer = setTimeout(() => this._finishCal(), AUDIO_CFG.CAL_MS)
      } else {
        this.setData({ voiceStage: 'sing',
          voiceHint: '🎤 正在录这一句 · 唱完点「结束并分析」（最多 10 秒）', voiceNeedAuth: false })
        if (V.timer) clearTimeout(V.timer)
        V.timer = setTimeout(() => { if (V.stage === 'sing') this.stopVoiceAndAnalyze() }, AUDIO_CFG.MAX_MS)
      }
    })
  },

  _stopRec() {
    if (this._voice.timer) { clearTimeout(this._voice.timer); this._voice.timer = null }
    if (this._voice.rec) { try { this._voice.rec.stop() } catch (e) {} }
  },

  /* 3 秒校准：音频包络三脉冲 vs 腰带校准段三脉冲，算固定偏移 */
  _finishCal() {
    const V = this._voice
    this._stopRec()
    const pcm = pcmJoin(V.chunks)
    V.calPcm = pcm
    const audioEnv = rmsEnvelope(pcm, AUDIO_CFG.sampleRate)
    const belt = this._frames.slice(V.beltStart)
    const beltEnv = beltEnvelope(belt, EFF_HZ)
    const al = pulseAlign(audioEnv, beltEnv)
    V.lagMs = al.lagMs; V.conf = al.conf
    const ok = al.ok || al.conf === '互相关'
    const txt = ok ? ('已对齐 · 偏移 ' + al.lagMs.toFixed(0) + 'ms（' + al.conf + '）')
                   : ('校准不稳（' + al.conf + '），建议重数一次')
    /* ★ v39：频谱截面只依赖音频，不该被腰带对齐失败挡住。
       校准不稳时 lagMs 置 0，结果卡标注「未对齐（腰带问题清单不可用）」，但仍继续录音并出图。 */
    if (!ok) V.lagMs = 0
    V.unaligned = !ok
    this.setData({ voiceAlignText: txt,
      voiceHint: ok ? '对齐完成 · 现在开始唱一句，唱完点「结束并分析」'
                    : '继续录一句即可看频谱（腰带对齐不稳，气息问题清单仅供参考）' })
    V.beltStart = this._frames.length
    /* 立刻自动开正式录音，学生感觉就是「选完就开唱」 */
    setTimeout(() => this._startAudio('sing'), 120)
  },

  stopVoiceAndAnalyze() {
    const V = this._voice
    if (V.stage !== 'sing') {
      if (V.stage === 'cal') this._finishCal()
      return
    }
    this._stopRec()
    const pcm = pcmJoin(V.chunks)
    if (pcm.length < AUDIO_CFG.FFT_N) {
      V.stage = 'idle'
      this.setData({ voiceStage: 'idle', voiceHint: '录音太短，请重来一次' }); return
    }
    V.pcm = pcm
    this._analyzeVoice()
  },

  /* 离线分析：每 100ms 一帧谱，按 lagMs 映射到腰带帧，生成按时间排序的问题清单 */
  _analyzeVoice() {
    const V = this._voice, sr = AUDIO_CFG.sampleRate
    const durMs = Math.min(AUDIO_CFG.MAX_MS, Math.floor(V.pcm.length / sr * 1000))
    const nF = Math.max(1, Math.floor(durMs / AUDIO_CFG.STEP_MS))
    const frames = [], tendencies = []
    let rmsMax = 1e-9
    for (let i = 0; i < nF; i++) {
      const tMs = i * AUDIO_CFG.STEP_MS
      const sp = spectrumAt(V.pcm, Math.round(tMs / 1000 * sr), sr)
      if (sp.rms > rmsMax) rmsMax = sp.rms
      frames.push({ t: tMs, db: sp.db, log: logSpectrum(sp.db, sr, AUDIO_CFG.FFT_N, sr / 2),
        rms: sp.rms, feat: sp.feat, beltIdx: -1 })
    }
    /* 腰带映射：音频 t + 固定偏移 = 腰带时刻；用最接近的帧索引 */
    const tBase = this._frames.length ? this._frames[V.beltStart] ? this._frames[V.beltStart].t : 0 : 0
    frames.forEach(f => {
      const bt = tBase + (f.t + V.lagMs)
      let lo = V.beltStart, hi = this._frames.length - 1, best = -1, bd = Infinity
      while (lo <= hi) {
        const m = (lo + hi) >> 1, d = Math.abs((this._frames[m].t || 0) - bt)
        if (d < bd) { bd = d; best = m }
        if ((this._frames[m].t || 0) < bt) lo = m + 1; else hi = m - 1
      }
      f.beltIdx = (bd < 300) ? best : -1
    })
    /* 有声判定 + 唱法启发式倾向（只给依据，不给准确率） */
    const vt = V.type
    frames.forEach(f => {
      f.voiced = f.rms > rmsMax * 0.032
      f.tend = f.voiced ? voiceTendency(f.feat, vt) : null
      if (f.tend && f.voiced) tendencies.push(f.tend.ok)
    })
    /* 问题清单：声音持续时腰带已染色（不标准/待改进/放松/塌陷/局部松抖）→ 该时段不对 */
    const issues = []
    const mergeAdd = (t, level, why) => {
      const last = issues[issues.length - 1]
      if (last && last.why === why && t - last.t1 <= AUDIO_CFG.STEP_MS * 2) { last.t1 = t + AUDIO_CFG.STEP_MS; return }
      issues.push({ t0: t, t1: t + AUDIO_CFG.STEP_MS, level: level, why: why,
        label: (t / 1000).toFixed(1) + 's', cursor: Math.round(t / AUDIO_CFG.STEP_MS) })
    }
    frames.forEach(f => {
      if (!f.voiced || f.beltIdx < 0) return
      const bf = this._frames[f.beltIdx]
      const mk = bf ? bf.mark : ''
      if (mk === 'bad' || mk === 'warn') {
        mergeAdd(f.t, mk === 'bad' ? 'bad' : 'warn', (bf.markWhy || (mk === 'bad' ? '不标准' : '待改进')))
      }
    })
    /* 声音持续但腰带完全没动作：气掉了但还在唱 */
    frames.forEach(f => {
      if (!f.voiced || f.beltIdx < 0) return
      const bf = this._frames[f.beltIdx]
      if (bf && !bf.mark) {
        let amp = 0
        const a = Math.max(V.beltStart, f.beltIdx - Math.round(EFF_HZ * 0.4))
        const b = Math.min(this._frames.length - 1, f.beltIdx + Math.round(EFF_HZ * 0.4))
        let mx = -Infinity, mn = Infinity
        for (let i = a; i <= b; i++) { const v = this._frames[i].f || 0; if (v > mx) mx = v; if (v < mn) mn = v }
        amp = mx - mn
        const ref = Math.max(0.05, (this._ampRef || 0) / 2)
        if (amp < ref * 0.12) mergeAdd(f.t, 'warn', '声音持续但腹压几乎没动（支撑没接上）')
      }
    })
    issues.sort((a, b) => a.t0 - b.t0)

    /* ★ v35 唱法偏差时段：连续「倾向不符」的有声帧合并成一条，
       与气息问题完全分开 —— 前者显示在频谱图，后者仍显示在腰带曲线。 */
    const devIssues = []
    frames.forEach(f => {
      if (!f.voiced || !f.tend || f.tend.ok) return
      const why = f.tend.why
      const last = devIssues[devIssues.length - 1]
      if (last && last.why === why && f.t - last.t1 <= AUDIO_CFG.STEP_MS * 2) { last.t1 = f.t + AUDIO_CFG.STEP_MS; return }
      devIssues.push({ t0: f.t, t1: f.t + AUDIO_CFG.STEP_MS, why: why,
        label: (f.t / 1000).toFixed(1) + 's', cursor: Math.round(f.t / AUDIO_CFG.STEP_MS),
        bands: devBandsOf(f.tend).map(b => b.label) })
    })
    const devBars = devIssues.map(x => ({
      left: (x.t0 / Math.max(durMs, 1) * 100),
      width: Math.max(1.2, (x.t1 - x.t0) / Math.max(durMs, 1) * 100),
      cursor: x.cursor
    }))
    V.devIssues = devIssues; V.devBars = devBars
    V.frames = frames; V.issues = issues; V.cursor = 0; V.stage = 'done'
    const hit = tendencies.length ? Math.round(tendencies.filter(Boolean).length / tendencies.length * 100) : 0
    const td = '启发式倾向 ' + hit + '% 帧符合 ' + (vt ? vt.label : '') + ' 参考区间（' + tendencies.length + ' 个有声帧）· 仅供看依据，不是分类准确率'
    this.setData({
      voiceStage: 'done', voiceSpecOn: true,
      voiceHint: '分析完成 · 拖时间轴看那一瞬的频谱（截图即可，不导出对照表）',
      voiceCursor: 0, voiceCursorMax: Math.max(0, frames.length - 1), voiceCursorText: '0.0s',
      voiceSummary: '一句 ' + (durMs / 1000).toFixed(1) + 's · ' + frames.length + ' 帧谱 · ' +
        (V.unaligned ? '未对齐（腰带问题清单不可用，频谱不受影响）' : '对齐 ' + V.lagMs.toFixed(0) + 'ms'),
      voiceTendencyText: td,
      voiceIssues: issues.map((x, i) => ({ n: i, label: x.label, why: x.why, level: x.level, cursor: x.cursor })),
      voiceDevIssues: devIssues.map((x, i) => ({ n: i, label: x.label, why: x.why,
        bands: x.bands.join(' / '), cursor: x.cursor })),
      voiceDevBars: devBars, voiceDurMs: durMs,
      voiceDebug: true
    }, () => { this._initSpecCanvas(); this.drawChart() })
  },

  _initSpecCanvas() {
    const q = wx.createSelectorQuery()
    q.select('#specCanvas').fields({ node: true, size: true }).exec(r => {
      if (!r || !r[0] || !r[0].node) return
      const cv = r[0].node, ctx = cv.getContext('2d')
      const dpr = (wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : 2) || 2
      cv.width = r[0].width * dpr; cv.height = r[0].height * dpr
      ctx.scale(dpr, dpr)
      this._voice.specCtx = ctx
      this._voice.specW = r[0].width; this._voice.specH = r[0].height
      this.drawSpectrum()
    })
  },

  /* ★ 频谱截面：X 对数频率 80~16k，Y 能量 dB(-60~0)，只画游标那一帧。
     v39 抽出绘制内核，唱法判定与唱法识别共用同一套视图。 */
  drawSpectrum() {
    const V = this._voice, ctx = V.specCtx
    if (!ctx || V.stage !== 'done' || !V.frames.length) return
    const f = V.frames[Math.min(V.cursor, V.frames.length - 1)]
    /* v34 链路只处理小程序自己录的 48k 音频 */
    const fTop = AUDIO_CFG.sampleRate / 2
    this._paintSpec(ctx, V.specW || 320, V.specH || 180, f, true, fTop)
    this._setSpecText(this._specTextOf(f, true, fTop), 'voiceSpecInfoText', 'voiceSpecDevText')
  },

  _paintSpec(ctx, W, H, f, debug, fMax) {
    const L = 34, R = 8, T = 10, B = 22, pw = W - L - R, ph = H - T - B
    /* ★ v77 频率轴上限 = 本句 Nyquist，刻度自动生成、不写死 16k/24k */
    const fTop = fMax || (this._vp.cfg && this._vp.cfg.F_MAX) || AUDIO_CFG.F_MAX
    ctx.clearRect(0, 0, W, H)
    ctx.fillStyle = '#f7f9f8'; ctx.fillRect(L, T, pw, ph)
    /* 对数频率刻度（行业标准）：1/2/5 序列铺到轴上限内 */
    const ticks = []
    for (let d = 1; d <= 100000; d *= 10)
      for (const m of [1, 2, 5]) { const t = d * m; if (t >= AUDIO_CFG.F_MIN && t <= fTop * 1.001) ticks.push(t) }
    const lo = Math.log(AUDIO_CFG.F_MIN), hi = Math.log(fTop)
    ctx.font = '9px sans-serif'; ctx.textAlign = 'center'
    ticks.forEach(t => {
      if (t > fTop) return
      const x = L + (Math.log(t) - lo) / (hi - lo) * pw
      ctx.strokeStyle = '#e6eceb'; ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke()
      ctx.fillStyle = '#9aabaa'
      ctx.fillText(t >= 1000 ? (t / 1000) + 'k' : String(t), x, H - 6)
    })
    for (let d = 0; d >= AUDIO_CFG.DB_FLOOR; d -= 20) {
      const y = T + (0 - d) / (0 - AUDIO_CFG.DB_FLOOR) * ph
      ctx.strokeStyle = '#e6eceb'
      ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + pw, y); ctx.stroke()
      ctx.textAlign = 'right'; ctx.fillStyle = '#9aabaa'; ctx.fillText(String(d), L - 4, y + 3)
    }
    /* ★ v87 参考 VoceVista「泛音参考线」+ Sundberg 歌手共振峰区：
       只画淡色参考，不写图内文字（遵守 v54）、不进判定、不改谱线。 */
    const sfA = AP_SF[0], sfB = Math.min(AP_SF[1], fTop)
    if (sfB > sfA) {
      const x0 = L + (Math.log(sfA) - lo) / (hi - lo) * pw
      const x1 = L + (Math.log(sfB) - lo) / (hi - lo) * pw
      ctx.fillStyle = 'rgba(138,106,178,0.07)'
      ctx.fillRect(x0, T, Math.max(2, x1 - x0), ph)
    }
    const f0 = f.feat && f.feat.f0
    if (f0 > 60) {
      ctx.strokeStyle = 'rgba(63,111,112,0.20)'; ctx.lineWidth = 1
      ctx.setLineDash([2, 4])
      for (let k = 1; k <= 8; k++) {
        const hz = k * f0
        if (hz > fTop) break
        const x = L + (Math.log(Math.max(AUDIO_CFG.F_MIN, hz)) - lo) / (hi - lo) * pw
        if (x >= L && x <= L + pw) { ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke() }
      }
      ctx.setLineDash([])
    }
    /* ★ v35 侦错模式：把「偏离所选唱法参考区间」的频带直接画在频谱图上。
       ★ v53：不再逐频带写 label —— 多个频带都从 80Hz 起，旧版把文字堆在同一行
       同一 x，完全重叠看不清。改在顶部汇总成两行短文本（见下）。 */
    let devBands = []
    if (debug && f.voiced && f.tend) devBands = devBandsOf(f.tend, fTop)
    devBands.forEach(b => {
      const x0 = L + (Math.log(b.lo) - lo) / (hi - lo) * pw
      const x1 = L + (Math.log(Math.min(b.hi, fTop)) - lo) / (hi - lo) * pw
      ctx.fillStyle = b.level === 'bad' ? 'rgba(196,86,70,0.14)' : 'rgba(190,150,60,0.12)'
      ctx.fillRect(x0, T, Math.max(2, x1 - x0), ph)
      ctx.strokeStyle = b.level === 'bad' ? 'rgba(196,86,70,0.55)' : 'rgba(190,150,60,0.5)'
      ctx.lineWidth = 1; ctx.setLineDash([3, 3])
      ctx.strokeRect(x0, T, Math.max(2, x1 - x0), ph)
      ctx.setLineDash([])
    })
    /* 该帧谱：★ v53 x 按【频带中心频率】映射到对数轴，
       不再按索引等距 —— skew 后频带非均匀，按索引画会与刻度/高亮错位。 */
    ctx.strokeStyle = f.voiced ? '#3f6f70' : '#b6c7c5'
    ctx.lineWidth = 1.6; ctx.beginPath()
    for (let k = 0; k < f.log.length; k++) {
      const x = L + (Math.log(bandCenterHz(k, f.log.length, fTop)) - lo) / (hi - lo) * pw
      const y = T + Math.min(1, Math.max(0, (0 - f.log[k]) / (0 - AUDIO_CFG.DB_FLOOR))) * ph
      if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
    }
    ctx.stroke()
    /* ★ v54 图内不再写任何信息/侦错文字 —— 它们移到频谱卡 canvas 上方的 wxml 行，
       由 _specTextOf + _setSpecText 驱动。图里只剩刻度、网格、频带高亮与谱线，
       曲线不再被半透明底条和文字遮挡。 */
  },

  /* ★ v54 频谱图外上方两行文字的内容：帧信息 + 侦错汇总（两条链路共用）。
     canvas 只负责画，文字交给 wxml，天然不遮挡、可换行、可复制。 */
  _specTextOf(f, debug, fMax) {
    const info = 'F0 ' + (f.feat.f0 || 0).toFixed(0) + 'Hz · H1−H2 ' + (f.feat.h12 || 0).toFixed(0) +
      'dB · 倾斜 ' + (f.feat.tilt || 0).toFixed(0) + 'dB' + (f.voiced ? '' : ' · 静音')
    /* ★ v58 侦错框常驻：无偏离也返回固定占位串，避免 wx:if 增删节点导致播放时跳来跳去。
       框高在 wxss 里锁死为两行，文字变化不再改变版面高度。 */
    let dev = ''
    if (debug) {
      if (f.voiced && f.tend) {
        const bands = devBandsOf(f.tend, fMax)
        if (bands.length) {
          const d0 = f.tend.dev && f.tend.dev[0]
          dev = '⚠ 偏离频带：' + bands.map(b => b.label).join(' / ') +
            (d0 && d0.text ? '｜' + d0.text : '')
        }
      }
      if (!dev) dev = '✅ 本帧未检出偏离频带' + (f.voiced ? '' : '（静音 / 音间，不参与判定）')
    }
    return { info: info, dev: dev }
  },
  /* 只在文字真的变了才 setData：20ms 游标拖动时不会刷屏 */
  _setSpecText(t, infoKey, devKey) {
    const d = {}
    if (t.info !== this.data[infoKey]) d[infoKey] = t.info
    if (t.dev !== this.data[devKey]) d[devKey] = t.dev
    if (Object.keys(d).length) this.setData(d)
  },

  /* ★ v39 唱法识别：从已算好的紧凑谱矩阵取一帧，复用同一绘制内核（不重跑 FFT） */
  drawVpSpec() {
    const V = this._vp, ctx = V.specCtx
    if (!V.fp || !V.fp.rows.length) return
    /* ★ v40：节点被 wx:if 重建 / 弹窗关闭后旧 ctx 失效 → 重新取节点再画 */
    if (!ctx) { this._initVpSpecCanvas(); return }
    /* ★ v42：游标走 20ms 细包络索引，频谱取时间上最近的一帧（不重跑 FFT） */
    const envMs = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    const stepMs = V.cfg ? V.cfg.STEP_MS : 100
    const fi = Math.max(0, Math.min(V.fp.rows.length - 1, Math.round(V.cursor * envMs / stepMs)))
    const r = String(V.fp.rows[fi]).split('|')
    const q = r.length > 6 ? r[6].split(',') : []
    const log = new Float32Array(q.length)
    for (let k = 0; k < q.length; k++) log[k] = Number(q[k]) / 10
    const feat = { f0: Number(r[2]), h12: Number(r[3]), tilt: Number(r[4]), harm: Number(r[5]) }
    const rms = Number(r[1])
    let rmsMax = 1e-9
    V.fp.rows.forEach(x => { const v = Number(String(x).split('|')[1]); if (v > rmsMax) rmsMax = v })
    const voiced = rms > rmsMax * 0.032
    const vt = VOICE_TYPES[this.data.vpTypeIdx] || VOICE_TYPES[0]
    const tend = voiced ? voiceTendency(feat, vt) : null
    const frame = { log: log, feat: feat, voiced: voiced, tend: tend }
    const fTop = V.cfg ? V.cfg.F_MAX : AUDIO_CFG.F_MAX
    this._paintSpec(ctx, V.specW || 320, V.specH || 180, frame, true, fTop)
    this._setSpecText(this._specTextOf(frame, true, fTop), 'vpSpecInfoText', 'vpSpecDevText')
    function f_ok() { return !!(V.fp && V.fp.rows && V.fp.rows.length) }
  },

  _initVpSpecCanvas(retry) {
    const V = this._vp, gen = V.gen
    /* 旧节点可能已随 wx:if 销毁，先清引用，绝不拿失效 ctx 画 */
    V.specCtx = null
    const q = wx.createSelectorQuery()
    q.select('#vpSpecCanvas').fields({ node: true, size: true }).exec(r => {
      if (gen !== V.gen || !V.fp) return       /* ★ v50 重置后不复活画布 */
      if (!r || !r[0] || !r[0].node) {
        /* 主页面 wx:if 刚置 true 时节点可能还没渲染完，重试一次即可 */
        if (!retry) setTimeout(() => { if (gen === V.gen) this._initVpSpecCanvas(true) }, 60)
        return
      }
      const cv = r[0].node, ctx = cv.getContext('2d')
      const dpr = (wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : 2) || 2
      cv.width = r[0].width * dpr; cv.height = r[0].height * dpr
      ctx.scale(dpr, dpr)
      V.specCtx = ctx; V.specW = r[0].width; V.specH = r[0].height
      this.drawVpSpec()
      this._initVpWaveCanvas()
    })
  },

  /* 拖动实时刷谱：直接重画这一帧，不 setData 回写游标值 */
  /* v41 频谱截面 + 声波游标一起重画 */
  _vpRedraw() { if (!this._vp.fp || !this._vp.cfg) return; this.drawVpSpec(); this.drawVpWave() },

  /* ★ 声波时间轴：直接读谱矩阵每行的 rms 包络，不重跑 FFT、不重解析 PCM。
     上下对称柱状 = 这句录音的声波；竖线 = 当前游标那一帧。 */
  drawVpWave() {
    const V = this._vp, ctx = V.waveCtx
    if (!V.fp || !V.fp.rows.length) return
    if (!ctx) { this._initVpWaveCanvas(); return }
    const env = V.fp.envelope
    const rows = V.fp.rows
    const n = env && env.length ? env.length : rows.length
    const W = V.waveW || 320, H = V.waveH || 48, mid = H / 2
    ctx.clearRect(0, 0, W, H)
    ctx.fillStyle = '#f7f9f8'; ctx.fillRect(0, 0, W, H)
    /* 侦错模式：偏差段在声波上打淡红底，一眼看出哪个字偏了 */
    if (this.data.vpDevBars && this.data.vpDevBars.length) {
      ctx.fillStyle = 'rgba(196,86,70,0.10)'
      this.data.vpDevBars.forEach(b => ctx.fillRect(b.left / 100 * W, 0, b.width / 100 * W, H))
    }
    /* 时间刻度（每 5s），方便对齐「第几秒唱了哪个字」 */
    const step = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    const dur = n * step / 1000
    ctx.strokeStyle = '#e6eceb'; ctx.lineWidth = 1
    ctx.font = '8px sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#9aabaa'
    for (let t = 0; t <= dur + 0.001; t += 5) {
      const x = (t / Math.max(dur, 0.001)) * W
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke()
      ctx.fillText(t + 's', Math.min(Math.max(x, 12), W - 12), H - 2)
    }
    /* rms 包络 → 上下对称声波 */
    let mx = 1e-9
    const amp = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const v = env && env.length ? Number(env[i]) : (Number(String(rows[i]).split('|')[1]) || 0)
      amp[i] = v; if (v > mx) mx = v
    }
    const bw = Math.max(0.6, W / n), half = mid - 6
    ctx.fillStyle = '#3f6f70'
    for (let i = 0; i < n; i++) {
      const h = Math.max(0.8, amp[i] / mx * half)
      ctx.fillRect(i * W / n, mid - h, bw, h * 2)
    }
    ctx.strokeStyle = '#b6c7c5'; ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(W, mid); ctx.stroke()
    /* 游标竖线：拉到哪一帧，上面频谱就显示哪一帧 */
    const cx = (n > 1 ? V.cursor / (n - 1) : 0) * W
    ctx.strokeStyle = '#c45646'; ctx.lineWidth = 2
    ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke()
    ctx.fillStyle = '#c45646'; ctx.beginPath();
    ctx.moveTo(cx - 4, 0); ctx.lineTo(cx + 4, 0); ctx.lineTo(cx, 6); ctx.closePath(); ctx.fill()
  },

  _initVpWaveCanvas(retry) {
    const V = this._vp, gen = V.gen
    V.waveCtx = null
    const q = wx.createSelectorQuery()
    q.select('#vpWaveCanvas').fields({ node: true, size: true, rect: true }).exec(r => {
      /* ★ v72 与 _initVpSpecCanvas 同口径：重置后残留查询回调不复活画布 */
      if (gen !== V.gen || !V.fp) return
      if (!r || !r[0] || !r[0].node) {
        if (!retry) setTimeout(() => { if (gen === V.gen) this._initVpWaveCanvas(true) }, 60)
        return
      }
      const cv = r[0].node, ctx = cv.getContext('2d')
      const dpr = (wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : 2) || 2
      cv.width = r[0].width * dpr; cv.height = r[0].height * dpr
      ctx.scale(dpr, dpr)
      V.waveCtx = ctx; V.waveW = r[0].width; V.waveH = r[0].height
      V.waveLeft = r[0].left || 0
      this.drawVpWave()
    })
  },

  /* ★ v42 触摸定位：手碰到声波条就直接跳到那个时刻，按住滑动连续跟随。
     不再有圆点滑块 / 边缘手势，也不会「一拖就返回上一页」。 */
  onVpWaveTouch(e) {
    const V = this._vp
    if (!V.fp || !V.fp.envelope) return
    const tp = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0])
    if (!tp) return
    const x = (tp.clientX != null ? tp.clientX : tp.pageX) - (V.waveLeft || 0)
    const W = V.waveW || 320, n = V.fp.envelope.length
    const v = Math.max(0, Math.min(n - 1, Math.round(x / Math.max(W, 1) * (n - 1))))
    V.cursor = v; this._vpRedraw()
    const envMs = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    const txt = (v * envMs / 1000).toFixed(2) + 's'
    if (txt !== this.data.vpCursorText) this.setData({ vpCursorText: txt })
    this._vpUpdateNow(v)
    /* ★ v43 播放中拖声波条，声音同步跳过去；v48 同时解除起播护栏 */
    if (V.playing && V.audio) { V.pendingSeek = null; try { V.audio.seek(v * envMs / 1000) } catch (e) {} }
  },
  /* 偏差条跳转：c 已是细包络索引，与触摸同一坐标系 */
  onVpCursor(e) {
    const v = Number((e.detail && e.detail.value) || 0)
    this._vp.cursor = Math.max(0, v); this._vpRedraw()
  },

  onVpDevBarTap(e) {
    const V = this._vp
    const c = Number(e.currentTarget.dataset.c) || 0
    V.cursor = c
    const envMs = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    this.setData({ vpCursor: c, vpCursorText: (c * envMs / 1000).toFixed(2) + 's' },
      () => { this._vpRedraw(); this._vpUpdateNow(c)
        if (V.playing && V.audio) { V.pendingSeek = null; try { V.audio.seek(c * envMs / 1000) } catch (e) {} } })
  },

  /* 拖动实时刷谱：不 setData 回写游标值，直接重画这一帧（零跨线程等待） */
  onVoiceCursor(e) {
    const v = Math.max(0, Math.min(this._voice.frames.length - 1, Number(e.detail.value) || 0))
    this._voice.cursor = v
    this.drawSpectrum()
    this.drawChart()
    const txt = (v * AUDIO_CFG.STEP_MS / 1000).toFixed(1) + 's'
    if (txt !== this.data.voiceCursorText) this.setData({ voiceCursorText: txt })
  },
  onVoiceIssueTap(e) {
    const c = Number(e.currentTarget.dataset.c) || 0
    this._voice.cursor = c
    this.setData({ voiceCursor: c, voiceCursorText: (c * AUDIO_CFG.STEP_MS / 1000).toFixed(1) + 's' },
      () => { this.drawSpectrum(); this.drawChart() })
  },
  /* ★ v35 侦错模式：开 → 频带高亮 + 偏差时段；关 → 正常显示 */
  onVoiceDevBarTap(e) {
    const c = Number(e.currentTarget.dataset.c) || 0
    this._voice.cursor = c
    this.setData({ voiceCursor: c, voiceCursorText: (c * AUDIO_CFG.STEP_MS / 1000).toFixed(1) + 's' },
      () => { this.drawSpectrum(); this.drawChart() })
  },
  onVoiceReset() {
    if (this._vp.stage === 'rec') this._vpStopRec()
    this._stopRec()
    const V = this._voice
    V.stage = 'idle'; V.frames = []; V.issues = []; V.cursor = 0; V.pcm = null
    this.setData({ voiceStage: 'idle', voiceSpecOn: false, voiceHint: '', voiceAlignText: '',
      voiceSummary: '', voiceTendencyText: '', voiceIssues: [], voiceCursor: 0, voiceCursorMax: 0,
      voiceDebug: true, voiceDevIssues: [], voiceDevBars: [], voiceNeedAuth: false,
      voiceSpecInfoText: '', voiceSpecDevText: '' })
  },
  /* ═══════════════════ v36 声音指纹采集（同页 · 纯本地） ═══════════════════
     两条入口：上传音频 / 录 20 秒 → 自动识别各自 (采样率, 位深) → 按原生规格每 100ms 一帧谱
     → 手机本地写 3-sheet xlsx → 打开/转发。全程零联网、零云函数。
     与 v34 唱法判定共用 AUDIO_CFG / spectrumAt / logSpectrum / RecorderManager。 */

  /* ★ v77 录音采样率 48000（官方合法值；pc 端不支持该参数，真机为准）；
     上传文件不走这里，其规格由 _vpDecode 识别后传进 _vpCfg。
     encodeBitRate 只对压缩格式生效，PCM 下保留原值不动，避免触发机型参数校验。
     ★ v52 录音选项统一出口：基础库 ≥3.17.3 才带 audioMode，否则自动跳过。
     recording = 高保真录音场景、无特殊处理；voiceChat/voiceRecognition 会启 NS/AGC，
     对我们「气声起音 + 噪底代理」这两条主判据是系统性污染，故主动关掉。 */
  _recOpts() {
    const o = { format: AUDIO_CFG.format, sampleRate: AUDIO_CFG.sampleRate,
      numberOfChannels: AUDIO_CFG.channels, frameSize: AUDIO_CFG.frameSize,
      encodeBitRate: 96000 }
    try {
      const sdk = wx.getSystemInfoSync().SDKVersion || ''
      const a = sdk.split('.').map(Number), b = AUDIO_CFG.audioModeMin.split('.').map(Number)
      let ok = true
      for (let i = 0; i < 3; i++) { if ((a[i] || 0) > (b[i] || 0)) { ok = true; break }
        if ((a[i] || 0) < (b[i] || 0)) { ok = false; break } }
      if (ok && sdk) o.audioMode = AUDIO_CFG.audioMode
    } catch (e) {}
    return o
  },
  /* ★ v77 逐句规格出口：SR / F_MAX / BITS 全部来自本句素材，不套全局常量。
     F_MAX = SR/2（Nyquist），BIN_HZ = SR/FFT_N；γ/K/FFT_N/F_MIN/步长不变，
     所以三 sheet 结构与列名生成不变，但数值按规格分组。 */
  _vpCfg(sr, bits) {
    const S = sr || AUDIO_CFG.sampleRate
    return { SR: S, BITS: bits || AUDIO_CFG.recordBitDepth,
      FFT_N: AUDIO_CFG.FFT_N, F_MIN: AUDIO_CFG.F_MIN, F_MAX: S / 2,
      BIN_HZ: S / AUDIO_CFG.FFT_N, BINS: AUDIO_CFG.LOG_BINS,
      STEP_MS: AUDIO_CFG.STEP_MS, ENV_MS: 20, MAX_MS: 600000, DB_FLOOR: AUDIO_CFG.DB_FLOOR,
      LOG_SKEW: AUDIO_CFG.LOG_SKEW, LOG_GAMMA: AUDIO_CFG.LOG_GAMMA }
  },
  onVpNoop() {},
  onVpTap() {
    if (this._voice.stage === 'cal' || this._voice.stage === 'sing') {
      wx.showToast({ title: '先结束唱法判定录音', icon: 'none' }); return
    }
    this._vpBaseChips()
    this.setData({ vpModal: true, vpBaseStatusText: this._vpBaseStatusText() }, () => {
      /* ★ v40：重开弹窗不销毁主页面频谱卡，但顺手重画一次，杜绝空白 */
      if (this.data.vpSpecOn) this._vpRedraw()
    })
  },
  /* 关闭弹窗只收起遮罩，频谱卡留在主页面、状态一概不清 */
  onVpCancel() { this.setData({ vpModal: false }) },
  onVpTypeTap(e) { this.setData({ vpTypeIdx: Number(e.currentTarget.dataset.i) || 0 }) },
  /* ★ v46 口径已确认：stiff 为声带模式第三取值，无二选一、无 pressed 副判据。 */
  /* ═══════════════════ v65 四类个人基准（可选） ═══════════════════
     交互：点某个唱法 chip → 进入该类基准采集模式 → 用现有「上传 / 录 20 秒」
     采一段「一二三」→ 复用 _vpAnalyze 全链路 → 按类存锚点 + 类内频段均值。
     采完自动退出基准模式；一类都没采时后续判定与 v64 完全同行为。 */
  /* ★ v73 四类基准按钮三态机：白（未采）→ 红（录制中）→ 绿（已存一个采样）。
     点白色＝直接开始录；录制中点同一按钮＝提前结束并储存；点绿色＝弹确认「删除并重录」。
     颜色由 vpBaseChips[].state 驱动，V.baseCaptureKey 记录当前正在录的类。 */
  _vpBaseChips() {
    const V = this._vp || {}, tb = loadTypeBaseline()
    const cap = V.baseCaptureKey || null
    const chips = VOICE_TYPES.map((v, i) => {
      const t = tb && tb.types && tb.types[v.key]
      const got = !!(t && t.words >= TYPE_BASE.minWords)
      const state = cap === v.key ? 'rec' : (got ? 'done' : 'idle')
      /* ★ v74：按钮很小，文字恒为唱法名，最多加一个「●」或「✓」标记，
         不追加「（录制中）/（N字）」说明，避免换行变形或显示不全。 */
      return { i: i, key: v.key, label: v.label, state: state,
        text: cap === v.key ? ('● ' + v.label) : (got ? ('✓ ' + v.label) : v.label),
        cls: 'vp-base-' + state,
        words: got ? t.words : 0,
        bands: got && t.meanLog ? t.meanLog.length : 0 }
    })
    const capLabel = cap ? ((VOICE_TYPES.find(v => v.key === cap) || {}).label || cap) : ''
    this.setData({ vpBaseChips: chips, vpBaseStatusText: this._vpBaseStatusText(),
      vpBaseModeIdx: cap ? VOICE_TYPES.findIndex(v => v.key === cap) : -1,
      /* ★ v75 采样/正式录界面分离：采样期间隐藏下方正式录区 */
      vpBaseCapturing: !!cap, vpBaseCaptureLabel: capLabel })
    return chips
  },
  /* 启动某类基准录制：先设一次性消费标记，再走现有录音/授权/校准链路 */
  _vpBaseStart(key) {
    const V = this._vp
    /* ★ v73 上一句还在分析/录制时不允许开新采样，否则 onVpRecord 会静默 return，
       按钮却停在红色，形成「录制中但没在录」的幽灵态。 */
    if (V.busy || (V.stage && V.stage !== 'idle')) {
      wx.showToast({ title: '上一句还没结束，稍后再录', icon: 'none' }); return }
    V.baseMode = key
    V.baseCaptureKey = key
    const lab = (VOICE_TYPES.find(v => v.key === key) || {}).label || key
    this.setData({ vpBaseModeText: '正在录【' + lab + '】基准：用' + lab +
      '说一次「一二三」，再点一次同一个按钮结束（或等 20 秒自动结束）',
      vpHint: '等待采集【' + lab + '】基准' })
    this._vpBaseChips()
    try { this.onVpRecord() }
    catch (e) { this._vpBaseCaptureAbort('启动录音失败：' + (e.message || '')); return }
    /* ★ v75 真机 wx.getSetting / wx.authorize 是异步的，onVpRecord() 返回时
       V.stage 必然还是 idle；v74 在这里同步检查 stage 会把刚置的红态立刻清掉，
       而异步授权回调随后照常启动录音 → chip 全白、下方「提前结束并分析」冒出来，
       采样句还被当成正式句分析。改为事件驱动：真正 start 成功才置确认标记，
       3 秒后仍未确认才回白，不依赖授权回调有多快。 */
    V.baseStartConfirmed = false
    const capKey = key, gen = V.gen
    setTimeout(() => {
      if (V.baseCaptureKey !== capKey || gen !== V.gen || V.baseStartConfirmed) return
      this._vpBaseCaptureAbort('录音未启动，按钮已回白，请再点一次重试')
    }, 3000)
  },
  /* 录制启动失败 / 录音太短：清录制态，按钮回白，不留下红色幽灵 */
  _vpBaseCaptureAbort(msg) {
    const V = this._vp
    if (V.baseCaptureKey == null) return
    V.baseCaptureKey = null; V.baseMode = null; V.busy = false; V.baseStartConfirmed = false
    this._vpBaseChips()
    this.setData({ vpBaseModeText: '', vpHint: msg || '基准录制已取消' })
  },
  onVpBaseTap(e) {
    const V = this._vp, i = Number(e.currentTarget.dataset.i)
    const vt = VOICE_TYPES[i]
    if (!vt) return
    const tb = loadTypeBaseline()
    const got = !!(tb && tb.types && tb.types[vt.key] &&
      tb.types[vt.key].words >= TYPE_BASE.minWords)
    /* 录制中点别的按钮：先结束当前这一句 */
    if (V.baseCaptureKey && V.baseCaptureKey !== vt.key) {
      wx.showToast({ title: '先结束当前基准录制', icon: 'none' }); return
    }
    if (V.baseCaptureKey === vt.key) {
      /* 红 → 结束并储存 */
      if (V.stage === 'cal') { wx.showToast({ title: '腰带校准中，稍后再结束', icon: 'none' }); return }
      if (V.stage === 'rec') { this.onVpStop(); return }
      this._vpBaseCaptureAbort('基准录制未在进行，已复位')
      return
    }
    if (got) {
      /* 绿 → 确认删除并重录 */
      const that = this
      wx.showModal({
        title: '删除并重录',
        content: '删除已存的【' + vt.label + '】基准（' + tb.types[vt.key].words +
          ' 字）并重新录制？删除后该类回到未采状态。',
        confirmText: '删除并重录', cancelText: '取消',
        success(r) {
          if (!r.confirm) return
          try {
            delete tb.types[vt.key]
            wx.setStorageSync(TYPE_BASE.key, tb)
            VOICE_CTX.typeBase = tb
          } catch (err) { wx.showToast({ title: '删除失败：' + (err.message || ''), icon: 'none' }); return }
          that._vpBaseChips()
          that._vpBaseStart(vt.key)
        }
      })
      return
    }
    /* 白 → 直接开始录 */
    this._vpBaseStart(vt.key)
  },
  /* ═══════════════ v69 云端基准库（多份存档 / 选用 / 删除） ═══════════════ */
  _vpCloudInit() {
    try {
      if (!wx.cloud || !wx.cloud.init) throw new Error('未开通云开发')
      wx.cloud.init({ env: wx.cloud.DYNAMIC_CURRENT_ENV, traceUser: false })
      let active = ''
      try { active = wx.getStorageSync(CLOUD_BASE.nameKey) || '' } catch (e) {}
      this._vp.cloudDocs = []
      this._vp.cloudFn = true       /* ★ v71 先试云函数；失败一次即本次会话降级直连 */
      this._vp.cloudGen = (this._vp.cloudGen || 0) + 1  /* 云端列表独立令牌，不绑分析代次 */
      this.setData({ vpCloudReady: true, vpCloudActive: active,
        vpCloudText: '云端：已连接（走云函数 ksstTypeBase；仅存分析后的基准数据）' })
      this._vpCloudRefresh(true)
    } catch (e) {
      this.setData({ vpCloudReady: false,
        vpCloudText: '云端：未开通/不可用（' + (e.message || '') + '）；本地基准仍可正常用' })
    }
  },
  _vpCloudColl() {
    try {
      if (!wx.cloud || !wx.cloud.database) return null
      return wx.cloud.database().collection(CLOUD_BASE.coll)
    } catch (e) { return null }
  },
  /* ★ v71 云函数统一入口：result 原样回传；callFunction 不可用/抛错 → 永久降级直连 */
  _vpCloudCall(action, data, cb) {
    const V = this._vp
    if (!wx.cloud || !wx.cloud.callFunction || V.cloudFn === false) { cb(null); return }
    try {
      wx.cloud.callFunction({ name: CLOUD_BASE.fn,
        data: Object.assign({ action: action }, data || {}) })
        .then(res => cb((res && res.result) || null))
        .catch(e => { V.cloudFn = false; cb(null) })
    } catch (e) { V.cloudFn = false; cb(null) }
  },
  /* 列表渲染：云函数给精简元数据、直连给完整文档，两种都能渲染 */
  _vpCloudRender(docs, silent, via) {
    const V = this._vp
    V.cloudDocs = (docs || []).slice(0, CLOUD_BASE.maxList)
    let active = ''
    try { active = wx.getStorageSync(CLOUD_BASE.nameKey) || '' } catch (e) {}
    const list = V.cloudDocs.map(d => {
      const tp = d.types || {}
      const n = d.n != null ? d.n :
        VOICE_TYPES.filter(v => tp[v.key] && tp[v.key].words >= TYPE_BASE.minWords).length
      const bands = d.bands != null ? d.bands :
        ((tp[VOICE_TYPES[0].key] || {}).meanLog || []).length
      return { id: d._id, name: d.name || '未命名', n: n,
        at: (d.at || '').slice(5, 16).replace('T', ' '),
        size: Math.round((d.sizeBytes || 0) / 1024) + 'KB',
        bands: bands,
        mismatch: !!(d.feature_def && d.feature_def !== typeBaseFingerprint()),
        active: active === (d.name || '') }
    })
    this.setData({ vpCloudReady: true, vpCloudActive: active,
      vpCloudList: list,
      vpCloudText: '云端：已连接（' + via + '） · 共 ' + list.length + ' 份基准' +
        (active ? ' · 当前选用「' + active + '」' : '') + (V.cloudNote || '') })
  },
  _vpCloudRefresh(silent) {
    const V = this._vp, gen = V.cloudGen || 0
    this._vpCloudCall('list', {}, r => {
      if (gen !== (V.cloudGen || 0)) return
      if (r && r.ok) { this._vpCloudRender(r.data, silent, '云函数'); return }
      if (r && r.err) {
        this.setData({ vpCloudText: '云端读取失败：' + r.err + '（本地基准仍可用）' }); return
      }
      this._vpCloudRefreshDirect(silent, gen)
    })
  },
  /* 云函数未部署时的客户端直连降级（列表上限 20 条、按时间倒序） */
  _vpCloudRefreshDirect(silent, gen) {
    const V = this._vp, c = this._vpCloudColl()
    if (!c) {
      if (!silent) wx.showToast({ title: '云端未开通，本地基准仍可用', icon: 'none' }); return }
    try {
      let q = c
      try { if (q.orderBy) q = q.orderBy('at', 'desc')
            if (q.limit) q = q.limit(CLOUD_BASE.directLimit) } catch (e) {}
      q.get().then(res => {
        if (gen !== (V.cloudGen || 0)) return
        this._vpCloudRender((res && res.data) || [], silent, '直连')
      }).catch(e => {
        if (gen !== (V.cloudGen || 0)) return
        this.setData({ vpCloudText: '云端读取失败：' + ((e && e.errMsg) || (e && e.message) || '') + '（本地基准仍可用）' })
      })
    } catch (e) {
      if (!silent) wx.showToast({ title: '云端不可用，本地基准仍正常用', icon: 'none' })
    }
  },
  onVpCloudName(e) { this.setData({ vpCloudName: e.detail.value }) },
  onVpCloudRefresh() { this._vpCloudRefresh(false) },
  /* 上传当前本地基准 → 一条云端文档；名称留空自动「基准 N」 */
  onVpCloudSave() {
    const tb = loadTypeBaseline()
    if (!this._vpCloudColl()) { wx.showToast({ title: '云端未开通，本地基准仍可用', icon: 'none' }); return }
    if (!tb || !tb.types || !Object.keys(tb.types).length) {
      wx.showToast({ title: '先采至少一类个人基准', icon: 'none' }); return }
    const n = (this._vp.cloudDocs || []).length
    const name = (this.data.vpCloudName || '').trim() || ('基准 ' + (n + 1))
    /* ★ v70 显式白名单：上传内容恒为「四类锚点 + 频段均值」 */
    const types = cloudPayloadOf(tb)
    if (!Object.keys(types).length) { wx.showToast({ title: '基准内容为空，请重新采集', icon: 'none' }); return }
    const fp = typeBaseFingerprint()
    let sizeBytes = 0
    try { sizeBytes = JSON.stringify(types).length } catch (e) {}
    const meta = { name: name, version: tb.version || VOICE_MODEL.version,
      subject: tb.subject || this.data.subject || '', feature_def: fp }
    const done = (kb) => {
      this._vp.cloudNote = ''      /* 上传后清掉上一次选用明细 */
      this.setData({ vpCloudName: '', vpCloudMismatch: '' })
      wx.showToast({ title: '已上传「' + name + '」（' + kb + 'KB）', icon: 'none' })
      this._vpCloudRefresh(true)
    }
    this._vpCloudCall('save', Object.assign({ types: types }, meta), r => {
      if (r && r.ok) { done(Math.round((r.sizeBytes || sizeBytes) / 1024)); return }
      if (r && r.err) { wx.showToast({ title: '上传失败：' + r.err, icon: 'none' }); return }
      this._vpCloudSaveDirect(types, meta, sizeBytes, done)
    })
  },
  _vpCloudSaveDirect(types, meta, sizeBytes, done) {
    const c = this._vpCloudColl()
    if (!c) { wx.showToast({ title: '云端未开通，本地基准仍可用', icon: 'none' }); return }
    const doc = { name: meta.name, at: new Date().toISOString(), version: meta.version,
      subject: meta.subject, types: types, feature_def: meta.feature_def,
      payload: CLOUD_BASE.payloadFields.join(','), sizeBytes: sizeBytes }
    try {
      c.add({ data: doc }).then(() => done(Math.round(sizeBytes / 1024)))
        .catch(e => wx.showToast({ title: '上传失败：' + ((e && e.errMsg) || (e && e.message) || ''), icon: 'none' }))
    } catch (e) { wx.showToast({ title: '云端不可用，本地基准未受影响', icon: 'none' }) }
  },
  /* 选用：把该文档写回本地当前基准缓存 → 判定内核 / 实时滑条零改动即可生效 */
  onVpCloudUse(e) {
    const V = this._vp, gen = V.cloudGen || 0, id = e.currentTarget.dataset.id
    const d = (V.cloudDocs || []).find(x => x._id === id)
    if (!d) { wx.showToast({ title: '基准不存在，请刷新云端', icon: 'none' }); return }
    /* 直连列表带完整 types → 同步选用；云函数列表只给元数据 → 按 _id 取回再选用 */
    if (d.types) { this._vpCloudApplyDoc(d); return }
    this._vpCloudCall('get', { _id: id }, r => {
      if (gen !== (V.cloudGen || 0)) return
      if (r && r.ok && r.doc) { this._vpCloudApplyDoc(r.doc); return }
      if (r && r.err) { wx.showToast({ title: '取回失败：' + r.err, icon: 'none' }); return }
      wx.showToast({ title: '请刷新云端列表后重试', icon: 'none' })
    })
  },
  _vpCloudApplyDoc(d) {
    const V = this._vp, gen = V.gen
    const tb = { version: d.version || VOICE_MODEL.version, types: cloudPayloadOf({ types: d.types || {} }),
      at: d.at, subject: d.subject || '' }
    /* ★ v70：口径指纹不匹配只提示建议重采，不阻塞选用、不改任何判定 */
    const mismatch = !!(d.feature_def && d.feature_def !== typeBaseFingerprint())
    const misTxt = mismatch ? ' ⚠ 基准口径已变，建议重采（仍可选用）' : ''
    try {
      wx.setStorageSync(TYPE_BASE.key, tb)
      wx.setStorageSync(CLOUD_BASE.nameKey, d.name || '')
    } catch (err) { wx.showToast({ title: '本地写入失败', icon: 'none' }); return }
    VOICE_CTX.typeBase = tb
    this._vpBaseChips()     /* ★ v73 选用云端基准 → 对应按钮立刻变绿 */
    /* 已有本句结果则重算结论，让主页面立刻反映新基准；不重跑 FFT。
       _vpRecognize 会写 vpModal:false，弹窗内选用时还原。 */
    const wasModal = this.data.vpModal
    if (this._vpAlive(gen) && V.fp && V.cfg) {
      try {
        this._vpRecognize(V.fp, V.cfg)
        if (!this._vpAlive(gen)) return
        this.setData({ vpModal: wasModal })
        this._vpExportLocal(V.fp, V.cfg)
      } catch (err) { wx.showToast({ title: '重算失败：' + (err.message || ''), icon: 'none' }) }
    }
    /* 明细挂到 cloudNote，由异步列表刷新统一带出，避免被 refresh 的文案覆盖 */
    V.cloudNote = ' · 锚点＋' +
      (d.bands != null ? d.bands :
        ((((d.types || {})[VOICE_TYPES[0].key] || {}).meanLog || []).length)) +
      ' 频段均值 · ' + Math.round((d.sizeBytes || 0) / 1024) + 'KB' + misTxt
    this.setData({ vpCloudActive: d.name || '', vpCloudMismatch: mismatch ? misTxt : '',
      vpBaseStatusText: this._vpBaseStatusText() })
    this._vpCloudRefresh(true)
  },
  onVpCloudDel(e) {
    const V = this._vp, id = e.currentTarget.dataset.id
    const d = (V.cloudDocs || []).find(x => x._id === id)
    if (!d) { wx.showToast({ title: '云端未开通或基准不存在', icon: 'none' }); return }
    const done = () => {
      this._vp.cloudNote = ''
      if ((d.name || '') === this.data.vpCloudActive) {
        try { wx.removeStorageSync(CLOUD_BASE.nameKey) } catch (err) {}
        this.setData({ vpCloudActive: '' })
      }
      wx.showToast({ title: '已删除「' + (d.name || '') + '」', icon: 'none' })
      this._vpCloudRefresh(false)
    }
    this._vpCloudCall('del', { _id: id }, r => {
      if (r && r.ok) { done(); return }
      if (r && r.err) { wx.showToast({ title: '删除失败：' + r.err, icon: 'none' }); return }
      const c = this._vpCloudColl()
      if (!c) { wx.showToast({ title: '云端未开通或基准不存在', icon: 'none' }); return }
      try {
        c.doc(id).remove().then(done)
          .catch(er => wx.showToast({ title: '删除失败：' + ((er && er.errMsg) || ''), icon: 'none' }))
      } catch (er) { wx.showToast({ title: '云端不可用', icon: 'none' }) }
    })
  },
  /* ★ v67 滑条初值：读本地缓存，缺省回到默认 50（与 v66 逐值一致） */
  _vpInitWeight() {
    let pct = Math.round(TYPE_BASE.voteWeight * 100)
    try { const v = wx.getStorageSync(TYPE_BASE.weightKey)
      if (isFinite(v) && v >= 0 && v <= 100) pct = Math.round(v) } catch (e) {}
    this.setData({ vpBaseWeightPct: pct,
      vpBaseWeightText: '规则 ' + (100 - pct) + '% ／ 基准 ' + pct + '%' })
  },
  /* ★ v68 真·实时：拖动每一帧（changing）都重跑 _vpRankCore 刷新结论；
     只有松手（change）才重写 Excel，避免 8.6MB 文件每帧落盘。 */
  onVpBaseWeight(e) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(e.detail.value) || 0)))
    try { wx.setStorageSync(TYPE_BASE.weightKey, pct) } catch (err) {}
    this.setData({ vpBaseWeightPct: pct,
      vpBaseWeightText: '规则 ' + (100 - pct) + '% ／ 基准 ' + pct + '%' })
    this._vpRankLive()
    if (e.type === 'change') this._vpApplyWeight()
  },
  /* ★ v68 权重相关派生量的唯一计算处：只吃已算好的字层与证据权重，
     不碰 PCM、不跑 FFT、不跑 analyzeNotes、不读画布，拖动每一帧都能实时跑。 */
  _vpRankCore(notes, weights, wSum, E, tb, tbActive, affOf, w, marked) {
    let affUsed = false
    const scores = VOICE_TYPES.map((vt, i) => {
      let ok = 0, hit = 0, aff = 0, affN = 0
      notes.forEach((n, k) => { const t = voiceTendency(n.feat, vt)
        if (t.ok) ok += weights[k]; hit += t.hit * weights[k]
        const a = affOf(n, vt)
        if (a != null) { aff += a * weights[k]; affN += weights[k]; affUsed = true }
      })
      const rate = ok / wSum
      const affRate = affN > 0 ? aff / wSum : 0
      const score = !tbActive ? rate : (affN > 0
        ? rate * (1 - w) + affRate * w
        : rate * (1 - w))
      return { idx: i, key: vt.key, label: vt.label,
        rate: rate, hit: hit / wSum, affRate: affRate, affN: affN, score: score }
    })
    const sortedByRate = scores.slice().sort((a, b) => (b.rate - a.rate) || (b.hit - a.hit))
    scores.sort((a, b) => (b.score - a.score) || (b.rate - a.rate) || (b.hit - a.hit))
    const best = scores[0], second = scores[1] || { rate: 0, score: 0 }
    const margin = affUsed ? (best.score - second.score)
      : (sortedByRate[0].rate - (sortedByRate[1] || {rate:0}).rate)
    const eff = Math.max(0, Math.min(1, (w - 0.5) / 0.5))
    const gate = best.rate * (1 - eff) +
      ((tbActive && best.affN > 0) ? best.affRate : best.rate) * eff
    const abstain = gate < E.abstainRate || margin < E.margin
    const evidence = { mode: E.mode, strength: Number(best.rate.toFixed(3)),
      coverage: Number((wSum / notes.length).toFixed(3)),
      margin: Number(margin.toFixed(3)),
      abstained: abstain, boundary: abstain || margin < E.margin * 2,
      noteCount: notes.length, weightedSum: Number(wSum.toFixed(3)),
      typeBaseUsed: affUsed, typeBaseWeight: affUsed ? w : 0,
      typeBasePct: Math.round(w * 100),
      affRate: Number(best.affRate.toFixed(3)) }
    const weak = abstain
    const conflict = !weak && best.label !== marked
    const result = weak ? '倾向不明' : best.label
    const why = '四类规则匹配率（按字·证据加权） ' + scores.map(x => x.label + ' ' + Math.round(x.rate * 100) + '%').join(' · ') +
      (affUsed ? ('｜类内典型度 ' + scores.map(x => x.label + ' ' +
        (x.affN > 0 ? Math.round(x.affRate * 100) + '%' : '—')).join(' · ')) : '')
    const evTxt = '证据强度 ' + evidence.strength.toFixed(2) + ' · 覆盖 ' +
      evidence.coverage.toFixed(2) + ' · 前二名余量 ' + evidence.margin.toFixed(2) +
      (affUsed ? ' · 四类基准已启用（规则 ' + Math.round((1-w)*100) + '% / 基准 ' + Math.round(w*100) + '%）' : '') +
      (abstain ? ' · ⚠ 已弃权（倾向不明，边界样本建议优先标注）' : ' · 判定已输出')
    const recText = conflict ? ('⚠ 识别为「' + result + '」，标注为「' + marked + '」')
      : (weak ? '识别：倾向不明（四类匹配率都偏低）' : '✅ 识别与标注一致：' + result)
    const action = conflict ? '待纠错' : (weak ? '未识别' : '识别与标注一致')
    return { scores: scores, best: best, second: second, margin: margin, abstain: abstain,
      weak: weak, conflict: conflict, result: result, why: why, evTxt: evTxt,
      recText: recText, action: action, evidence: evidence }
  },
  _vpTypeBaseTextOf(scores, tb) {
    const gotTypes = tb ? VOICE_TYPES.filter(v => tb.types[v.key] &&
      tb.types[v.key].words >= TYPE_BASE.minWords) : []
    return gotTypes.length
      ? ('四类个人基准：已采 ' + gotTypes.length + '/4 类（' + gotTypes.map(v => v.label).join('、') +
         '）· 本句类内典型度 ' + scores.map(x => x.label + ' ' +
           (x.affN > 0 ? x.affRate.toFixed(2) : '—')).join(' / ') +
         ' · 只作句级排序加成，不进单字判定')
      : '四类个人基准：未采集（可选，不采也能正常判定；四类各说一次「一二三」可在弹窗里采）'
  },
  /* ★ v68 实时：滑条每一帧只重跑 _vpRankCore，刷新结论相关字段。
     不写 xlsx、不重初始化画布、不关弹窗、不动纠错记录（老师的人工决定不被冲掉）。 */
  _vpRankLive() {
    const V = this._vp, C = V.rankCache
    if (!C || !V.rec || !V.fp || !V.cfg) return
    const w = Math.max(0, Math.min(1, (this.data.vpBaseWeightPct || 0) / 100))
    const R = this._vpRankCore(C.notes, C.weights, C.wSum, C.E, C.tb,
      C.tbActive, C.affOf, w, C.marked)
    V.evidence = R.evidence
    V.rec.result = R.result; V.rec.why = R.why; V.rec.scores = R.scores
    /* 拖权重让「冲突↔一致」翻转时，旧的人工纠错决定不再适用于新识别结果；
       只在翻转这一刻复位动作，其余帧保留老师的决定不被冲掉。 */
    const flip = V.rec.rankConflict !== R.conflict
    if (flip) { V.rec.rankConflict = R.conflict; V.rec.action = R.action }
    const d = {
      vpRecText: R.recText, vpRecWhy: R.why, vpConflict: R.conflict,
      vpRecIdx: R.weak ? -1 : R.best.idx, vpEvidenceText: R.evTxt,
      vpTypeBaseText: this._vpTypeBaseTextOf(R.scores, C.tb)
    }
    if (flip) d.vpAction = V.rec.action
    this.setData(d)
  },
  /* 松手后：结论已在拖动中实时更新；这里只重写一次 Excel 让文件与最终占比一致。 */
  _vpApplyWeight() {
    const V = this._vp, gen = V.gen
    if (!this._vpAlive(gen) || !V.rec) return
    try {
      this._vpRankLive()          /* 兜底：未经历 changing 直接 change 也刷新 */
      if (!this._vpAlive(gen)) return
      this._vpExportLocal(V.fp, V.cfg)
    } catch (err) { wx.showToast({ title: '权重应用失败：' + (err.message || ''), icon: 'none' }) }
  },
  _vpBaseStatusText() {
    const tb = loadTypeBaseline()
    const got = tb ? VOICE_TYPES.filter(v => tb.types[v.key] &&
      tb.types[v.key].words >= TYPE_BASE.minWords).map(v => v.label) : []
    return got.length ? ('个人基准：已采 ' + got.length + '/4 类（' + got.join('、') + '）')
      : '个人基准：未采集（可选，不采也能正常判定）'
  },
  onVpBaseClear() {
    try { wx.removeStorageSync(TYPE_BASE.key) } catch (e) {}
    VOICE_CTX.typeBase = null
    this._vpBaseChips()
    this.setData({ vpBaseStatusText: this._vpBaseStatusText(), vpTypeBaseText: '',
      vpHint: '已清除四类个人基准，四个按钮回到白色，后续判定回到原有句内口径' })
  },
  /* ★ v72：基准句不是正式结果。无论采集成功失败，都要把这一句的 fp/cfg/回听引用
     与界面一起清掉，并明确退出基准模式；否则 playReady/fp 残留会让 _vpAlive 误判成立、
     界面停在「分析完成」而下一句永远出不来。 */
  _vpClearBaseCapture(gen) {
    const V = this._vp
    if (gen !== V.gen) return
    const oldPath = V.playPath, old24 = V.wav24Path
    this._vpStopPlay(true)
    if (oldPath) { try { wx.getFileSystemManager().unlink({ filePath: oldPath, fail: () => {} }) } catch (e) {} }
    if (old24) { try { wx.getFileSystemManager().unlink({ filePath: old24, fail: () => {} }) } catch (e) {} }
    V.wav24Path = ''; V.srcBits = 0; V.specGuessed = false
    V.fp = null; V.cfg = null; V.rec = null; V.analysis = null; V.rankCache = null
    V.evidence = null; V.dim = null; V.cursor = 0; V.rawPcm = null; V.rawSr = 0
    V.localPath = ''; V.chunks = []; V.busy = false; V.baseMode = null
    V.baseCaptureKey = null; V.baseStartConfirmed = false
    V.beltLagUse = null; V.beltLink = null; V.beltCross = null
    /* ★ v73 采样落地（成功/失败）→ 按钮由红转绿或白 */
    this._vpBaseChips()
    this.setData({ vpBusy: false, vpStage: 'idle', vpBaseModeIdx: -1, vpBaseModeText: '',
      vpSpecOn: false, vpDevBars: [], vpTableRows: [], vpCursor: 0, vpCursorMax: 0,
      vpCursorText: '0.00s', vpPlayDiag: '', vpNowText: '', vpRecText: '', vpRecWhy: '',
      vpDimsText: '', vpRejectText: '', vpEvidenceText: '', vpTypeBaseText: '',
      vpSyllText: '', vpDriftText: '', vpSpecInfoText: '', vpSpecDevText: '',
      vpBaseStatusText: this._vpBaseStatusText() })
  },
  _vpSaveTypeBaseline(vtKey, fp, cfg, gen) {
    const V = this._vp
    if (!this._vpAlive(gen)) return
    const an = analyzeNotes(fp.rows, cfg.STEP_MS, cfg.ENV_MS || 20, fp.envelope, fp.noise, cfg)
    const notes = an.notes || []
    if (notes.length < TYPE_BASE.minWords) {
      this._vpClearBaseCapture(gen)
      this.setData({ vpInfo: '', vpAcousticText: '',
        vpHint: '基准采集失败：只检出 ' + notes.length + ' 个字，请清楚地说一次「一二三」；' +
          '按钮已回白色，点一次可重新录（不采也能正常判定）' })
      return
    }
    const keys = VOICE_MODEL.fold.features.concat(['f0', 'cpp', 'centroid'])
      .concat(VOICE_MODEL.airflow.features).concat([BELT_LINK.anchorKey])
    const anchors = {}
    keys.forEach(k => { anchors[k] = notes.map(n => n.feat[k]).filter(v => isFinite(v)) })
    const tb = loadTypeBaseline() || { version: VOICE_MODEL.version, types: {} }
    tb.version = VOICE_MODEL.version; tb.at = new Date().toISOString()
    tb.subject = this.data.subject || ''
    tb.types = tb.types || {}
    tb.types[vtKey] = { anchors: anchors, meanLog: meanLogOf(fp), words: notes.length,
      at: new Date().toISOString(), durMs: Math.round(fp.durMs || 0) }
    try { wx.setStorageSync(TYPE_BASE.key, tb) } catch (e) {
      this._vpClearBaseCapture(gen)
      this.setData({ vpInfo: '', vpAcousticText: '', vpHint: '个人基准保存失败：' + (e.message || '') +
        '；按钮已回白色，点一次可重新录' })
      return
    }
    VOICE_CTX.typeBase = tb
    /* ★ 成功也清：基准音频不该留成可播放的「正式结果」，下一句必须走 _vpRecognize */
    this._vpClearBaseCapture(gen)
    const lab = (VOICE_TYPES.find(v => v.key === vtKey) || {}).label || vtKey
    this.setData({
      vpHint: '已存【' + lab + '】基准（' + notes.length + ' 字 · ' + tb.types[vtKey].meanLog.length +
        ' 频段）；按钮已变绿，点绿色按钮可删除并重录，或直接开始正式测试',
      vpInfo: (fp.durMs / 1000).toFixed(1) + 's · ' + notes.length + ' 字 · 类内频段已存档' })
  },

  /* ★ v44 轻量定标：把本句的音级锚点存为个人基线，后续判定改用双锚点 z（置信度高） */
  onVpBaseline() {
    const V = this._vp, notes = (V.analysis || {}).notes || []
    if (notes.length < 4) { wx.showToast({ title: '先分析一句再定标（≥4 个字）', icon: 'none' }); return }
    const keys = VOICE_MODEL.fold.features.concat(['f0', 'cpp', 'centroid'])
      .concat(VOICE_MODEL.airflow.features).concat([BELT_LINK.anchorKey])
    const anchors = {}
    keys.forEach(k => { anchors[k] = notes.map(n => n.feat[k]).filter(v => isFinite(v)) })
    const bl = { version: VOICE_MODEL.version, at: new Date().toISOString(),
      subject: this.data.subject || '', anchors: anchors,
      onsets: notes.map(n => n.onset && n.onset.riseMs).filter(v => isFinite(v)) }
    try { wx.setStorageSync('ksst_voice_baseline', bl) } catch (e) {
      wx.showToast({ title: '基线保存失败', icon: 'none' }); return }
    VOICE_CTX.baseline = bl; VOICE_CTX.calibrated = true
    V.dim = V.dim || {}; V.dim.calibrated = true
    this.setData({ vpCalText: '个人基线：已定标（本句 ' + notes.length + ' 个字）' })
    wx.showToast({ title: '已存为个人基线', icon: 'none' })
  },
  onVpNote(e) { this.setData({ vpNote: e.detail.value }) },
  /* ★ v51 性别 / 声部：选填，仅写进 Excel 元数据供日后分层检验，绝不进入 judge() */
  onVpGender(e) { this.setData({ vpGender: e.detail.value }) },
  onVpVoicePart(e) { this.setData({ vpVoicePart: e.detail.value }) },
  /* ★ v60 砖墙 40Hz 开关：从原始 PCM 重新走一遍分析（判定/谱矩阵/回听一起换口径）。
     _vpAnalyze 内 ++V.gen 会作废旧回调；_vpAlive 挡住重置后的残留回调。 */
  onVpHpToggle(e) {
    const V = this._vp, on = !!e.detail.value
    this.setData({ vpHpOn: on }, () => {
      /* ★ v62 B6：真机 setData 回调在下一轮渲染才跑，期间 gen 可能已被别的链路递增；
         用旧 gen 守卫 + busy 直接 return 会留下「界面说开、数据是关」的口径不一致。
         改用当前 gen；分析进行中则回滚开关并提示，绝不留下不一致状态。 */
      const g = V.gen
      if (!this._vpAlive(g) || !V.rawPcm) return
      if (V.busy) {
        this.setData({ vpHpOn: !on })
        wx.showToast({ title: '分析进行中，请稍后再切换', icon: 'none' }); return
      }
      this._vpAnalyze(V.rawPcm, V.rawSr)
    })
  },
  _vpFail(msg) {
    /* ★ v73 录音太短 / 启动失败时按钮不能停在红色 */
    if (this._vp.baseCaptureKey != null) {
      this._vp.baseCaptureKey = null; this._vp.baseMode = null
      this._vp.baseStartConfirmed = false
      this._vpBaseChips(); this.setData({ vpBaseModeText: '' })
    }
    this.setData({ vpBusy: false, vpStage: 'idle', vpHint: '⚠ ' + msg })
  },
  _vpStopRec() {
    const V = this._vp
    if (V.timer) { clearTimeout(V.timer); V.timer = null }
    /* ★ v50：只在确实在录时才 stop()。idle 时调 stop 会触发录音 onError
       （stop record fail）→ _recordAuthFail 弹「录音权限」模态框，页面看起来卡死。 */
    if (V.stage === 'rec' || V.stage === 'cal') {
      if (this._voice.rec) { try { this._voice.rec.stop() } catch (e) {} }
      V.stage = 'idle'; V.busy = false
      this.setData({ vpStage: 'idle', vpBusy: false })
    }
  },

  /* ① 上传音频（微信聊天会话选文件） */
  onVpUpload() {
    /* ★ v73 基准按钮直采期间，下方上传入口一律拦住 */
    if (this._vp.baseCaptureKey != null ||
        this._vp.busy || this._vp.stage === 'rec') return
    const that = this
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['wav', 'mp3', 'm4a', 'aac', 'pcm'],
      success(res) {
        const f = res.tempFiles[0]
        if (!f) return
        that._vp.busy = true
        that._vp.srcKind = 'upload'   /* ★ v64 上传音频无共同脉冲，永不联动 */
        that.setData({ vpBusy: true, vpStage: 'analyzing', vpHint: '读取文件中…',
          vpInfo: '', vpAcousticText: '', vpLocalSize: '', vpRecText: '', vpRecWhy: '',
          vpConflict: false, vpRecIdx: -1, vpDevIssues: [], vpAction: '',
          vpSpecOn: false, vpDevBars: [], vpDebug: true,
          vpDimsText: '', vpRejectText: '', vpCalText: '' })
        wx.getFileSystemManager().readFile({
          filePath: f.path,
          success(r) { that._vpDecode(r.data, f.name || '') },
          fail(e) { that._vpFail('读取文件失败：' + (e.errMsg || '')) }
        })
      }
    })
  },
  _vpDecode(buf, name) {
    const that = this, low = name.toLowerCase()
    that._vp.specGuessed = false   /* ★ v77 每句重新判定，不带上一句的规格假设 */
    if (low.endsWith('.wav') || low.endsWith('.pcm')) {
      try {
        let p
        if (low.endsWith('.wav')) p = VP.parseWav(buf)
        else {
          /* ★ v77 裸 .pcm 没有文件头，无法识别规格：只能按 16bit/48k 假设，并明确告知 */
          const a = new Int16Array(buf)
          p = { pcm: new Float32Array(a.length), sr: AUDIO_CFG.sampleRate, bits: 16, guessed: true }
          for (let i = 0; i < a.length; i++) p.pcm[i] = a[i] / 32768
        }
        that._vp.srcBits = p.bits || 16
        that._vp.specGuessed = !!p.guessed
        that.setData({ vpHint: (p.guessed ? '裸 PCM 无文件头，按假设 16bit/48kHz' :
          '已识别 ' + (p.bits || 16) + 'bit / ' + p.sr + 'Hz') + ' → 按原生规格分析（不重采样）…' })
        const g = that._vp.gen
        setTimeout(() => { if (g === that._vp.gen) that._vpAnalyze(p.pcm, p.sr) }, 30)
      } catch (e) { that._vpFail('wav 解析失败：' + e.message + '（建议转成 16/24/32bit PCM wav）') }
      return
    }
    let ctx = null
    try { ctx = wx.createWebAudioContext ? wx.createWebAudioContext() : null } catch (e) {}
    if (!ctx || !ctx.decodeAudioData) {
      that._vpFail('这个机型不支持直接解 ' + low.split('.').pop() + '，请先转成 PCM wav 再上传'); return
    }
    that.setData({ vpHint: '尝试解码压缩音频…（若失败请转 wav）' })
    ctx.decodeAudioData(buf,
      audioBuf => {
        const ch = audioBuf.getChannelData ? audioBuf.getChannelData(0) : null
        if (!ch) { that._vpFail('解码后拿不到 PCM 声道数据，请转 wav'); return }
        const pcm = new Float32Array(ch.length)
        for (let i = 0; i < ch.length; i++) pcm[i] = ch[i]
        /* 压缩音频解码后是 Float32、没有位深概念，落盘统一写 32bit int wav 容器 */
        that._vp.srcBits = 32
        that.setData({ vpHint: '已解码 ' + audioBuf.sampleRate + 'Hz → 按原生采样率分析（不重采样）…' })
        const g = that._vp.gen
        setTimeout(() => { if (g === that._vp.gen) that._vpAnalyze(pcm, audioBuf.sampleRate) }, 30)
      },
      e => that._vpFail('解码失败（' + (e && e.errMsg || '格式不支持') + '）：请转成 PCM wav 再上传'))
  },

  /* ② 小程序直接录 20 秒（与 v34 共用单例，回调已分流） */
  onVpRecord() {
    /* ★ v73 基准按钮自己走 onVpRecord 启动；录制中再点下方「录 20 秒」无效，
       避免两个入口同时驱动同一套录音状态机。 */
    if (this._vp.baseCaptureKey != null && this._vp.stage !== 'idle') return
    if (this._vp.busy || this._voice.stage === 'cal' || this._voice.stage === 'sing') return
    const V = this._vp
    this._ensureRecordAuth(() => {
      V.srcKind = 'record'          /* ★ v64 只有内录可能有共同时间轴 */
      /* ★ v64：只有「内录 + 腰带已连接 + 已有帧」才可能拿到共同时间轴。
         上传音频来自别的会话，没有共同脉冲 → 永远标「气息未联动」。 */
      V.beltLagMs = null; V.beltT0 = 0; V.beltLink = null; V.beltCalOk = false
      /* ★ v75 基准采样不走腰带脉冲校准：那一套要求「一二三 + 每下顶肚子」，
         与基准「用该唱法说一次一二三」冲突；基准句也不需要气息联动。 */
      const canLink = this.data.connected && this._frames.length >= 20 && !V.baseCaptureKey
      if (canLink) this._vpStartCal()
      else this._vpStartRec()
    })
  },
  /* ★ v64 3 秒「一二三 + 每下顶一下肚子」脉冲校准：复用 pulseAlign / beltEnvelope，
     得到音频 0 时刻与腰带时刻的固定偏移；不稳则本次不联动，仍可正常录音。
     所有异步回调均用 gen 守卫 + _vpAlive，避免 v57 那类残留回调复活版面。 */
  _vpStartCal() {
    const V = this._vp, gen = V.gen
    V.chunks = []; V.busy = true; V.stage = 'cal'; V.localPath = ''
    V.calStart = this._frames.length
    this._pitchStop()   /* ★ v78 全局唯一录音管理器：正式录/基准采样前先让出话筒 */
    try { this._ensureRecorder().start(this._recOpts()) }
    catch (e) { V.stage = 'idle'; V.busy = false; this._vpFail('启动校准录音失败：' + (e.errMsg || '')); return }
    if (V.baseCaptureKey) V.baseStartConfirmed = true   /* ★ v75 启动确认 */
    this.setData({ vpBusy: true, vpStage: 'cal', vpHint: '腰带联动校准：数「一、二、三」，每下顶一下肚子（3 秒）',
      vpInfo: '', vpAcousticText: '', vpLocalSize: '', vpRecText: '', vpRecWhy: '', vpNeedAuth: false,
      vpConflict: false, vpRecIdx: -1, vpDevIssues: [], vpAction: '', vpBeltText: '',
      vpSpecOn: false, vpDevBars: [], vpDebug: true,
      vpDimsText: '', vpRejectText: '', vpCalText: '' })
    if (V.timer) clearTimeout(V.timer)
    /* ★ 用 gen + stage 守卫即可：_vpAlive 要求 fp/cfg 已存在（分析回调专用），
       录音开始前必然为 null，误用会让 3 秒校准永远不收尾。 */
    V.timer = setTimeout(() => { if (gen === V.gen && V.stage === 'cal') this._vpFinishCal() }, AUDIO_CFG.CAL_MS)
  },
  _vpFinishCal() {
    const V = this._vp, gen = V.gen
    if (V.stage !== 'cal') return
    if (V.timer) { clearTimeout(V.timer); V.timer = null }
    if (this._voice.rec) { try { this._voice.rec.stop() } catch (e) {} }
    V.stage = 'idle'
    const pcm = pcmJoin(V.chunks); V.chunks = []
    let ok = false, lag = 0, conf = ''
    try {
      const audioEnv = rmsEnvelope(pcm, AUDIO_CFG.sampleRate)
      const belt = this._frames.slice(V.calStart)
      const al = pulseAlign(audioEnv, beltEnvelope(belt, EFF_HZ))
      ok = al.ok || al.conf === '互相关'
      lag = al.lagMs; conf = al.conf
    } catch (e) { conf = '校准数据不足' }
    V.beltCalOk = ok
    V.beltLagMs = ok ? lag : null
    /* 正式录音的时间基准：校准段结束后的最后一帧（与旧 _analyzeVoice 的 beltStart 同口径） */
    V.beltT0 = this._frames.length ? this._frames[this._frames.length - 1].t : 0
    V.beltAlignText = ok ? ('已对齐 · 偏移 ' + lag.toFixed(0) + 'ms（' + conf + '）') : ('校准不稳（' + conf + '），本次不联动')
    setTimeout(() => { if (gen === V.gen) this._vpStartRec() }, 120)
  },
  _vpStartRec() {
    const V = this._vp
    V.chunks = []; V.busy = true; V.stage = 'rec'; V.localPath = ''
    V.srcBits = AUDIO_CFG.recordBitDepth   /* ★ v77 微信 frameBuffer 固定 16bit 小端 PCM；落盘同规格，不扩位深 */
    V.specGuessed = false                 /* 录音规格是确知的，不带上一句裸 PCM 的假设标记 */
    /* 未走校准时把时间基准落在录音起点（beltLagMs 为 null，不会用到） */
    if (!V.beltCalOk) V.beltT0 = this._frames.length ? this._frames[this._frames.length - 1].t : 0
    this._pitchStop()   /* ★ v78 全局唯一录音管理器：正式录/基准采样前先让出话筒 */
    try { this._ensureRecorder().start(this._recOpts()) }
    catch (e) { V.stage = 'idle'; V.busy = false; this._vpFail('启动录音失败：' + (e.errMsg || '')); return }
    if (V.baseCaptureKey) V.baseStartConfirmed = true   /* ★ v75 启动确认 */
    const hint = V.beltCalOk ? '🎤 正在录 20 秒（腰带已联动 · ' + V.beltAlignText + '）'
      : '🎤 正在录 20 秒…（自动结束，或点「提前结束」）'
    this.setData({ vpBusy: true, vpStage: 'rec', vpHint: hint,
      vpBaseCapturing: !!V.baseCaptureKey,
      vpInfo: '', vpAcousticText: '', vpLocalSize: '', vpRecText: '', vpRecWhy: '', vpNeedAuth: false,
      vpConflict: false, vpRecIdx: -1, vpDevIssues: [], vpAction: '',
      vpSpecOn: false, vpDevBars: [], vpDebug: true,
      vpDimsText: '', vpRejectText: '', vpCalText: '' })
    if (V.timer) clearTimeout(V.timer)
    const g = V.gen
    V.timer = setTimeout(() => { if (g === V.gen && V.stage === 'rec') this.onVpStop() }, 20000)
  },
  onVpStop() {
    const V = this._vp
    if (V.stage !== 'rec') return
    /* ★ v75 采样期间的结束只由采样按钮驱动；下方正式录区已隐藏，这里再兜一层 */
    if (V.timer) { clearTimeout(V.timer); V.timer = null }
    if (this._voice.rec) { try { this._voice.rec.stop() } catch (e) {} }
    V.stage = 'idle'
    const pcm = pcmJoin(V.chunks)      // v34 已有工具层，口径一致
    V.chunks = []
    if (pcm.length < AUDIO_CFG.FFT_N) { V.busy = false; this._vpFail('录音太短，没有有效数据'); return }
    this.setData({ vpHint: '录音完成，分析每一时刻…' })
    this._vpAnalyze(pcm, AUDIO_CFG.sampleRate)
  },

  /* ★ v49 全局音频选项：iOS 静音键 / 混音 / 扬声器。
     官方 setInnerAudioOption 全局生效，实例 obeyMuteSwitch 在部分 iOS 机型不足以绕过静音键。 */
  _vpAudioOption() {
    try {
      if (wx.setInnerAudioOption) wx.setInnerAudioOption({
        obeyMuteSwitch: false, mixWithOther: true, speakerOn: true })
    } catch (e) {}
  },
  /* 播放状态链写进主页面，不再只用一闪而过的 toast —— 真机没声音时能直接看到卡在哪一步 */
  _vpPlayDiag(msg) {
    const V = this._vp
    V.playDiag = (V.playDiag || []).concat([String(msg)]).slice(-6)
    this.setData({ vpPlayDiag: V.playDiag.join(' → ') })
  },
  /* ★ v49 本地回放：每次分析一句就重建这一句的 wav 与播放器实例。
     真机修复点：writeFileSync 不传 encoding（ArrayBuffer 时 encoding 只在 String 生效）、
     写后读回校验 RIFF/WAVE 头、再用 saveFileSync 拿正式保存路径（真机 wxfile://usr
     直拼路径在音频组件里可能被拒）、全程状态可见。 */
  _vpPreparePlay(pcm, sr) {
    const V = this._vp
    /* ★ v60 回听与判定吃同一份 PCM，由 _vpAnalyze 统一决定（砖墙40 或原始），
       所以「听见的」与「被分析的」永远一致。 */
    const old = V.playPath, old24 = V.wav24Path
    this._vpStopPlay(true)
    this._vpAudioOption()
    if (old) { try { wx.getFileSystemManager().unlink({ filePath: old, fail: () => {} }) } catch (e) {} }
    /* ★ v77 上一句的原生规格素材文件也回收，避免本地堆积 */
    if (old24) { try { wx.getFileSystemManager().unlink({ filePath: old24, fail: () => {} }) } catch (e) {} }
    V.wav24Path = ''
    V.playPath = ''; V.playReady = false; V.pendingSeek = null; V.playDiag = []
    this.setData({ vpPlayDiag: '' })
    /* ★ v77 另落一份【原生位深/采样率】素材 wav：与桌面导出器 v1.1 同思路，便于混用定标。
       位深取 V.srcBits（录音 16bit / 上传 24bit 或 32bit），采样率就是本句 sr，绝不擅自改写。
       真机 InnerAudioContext 对 24/32bit wav 的兼容性不确定，所以播放源仍是 16bit wav（下面），
       这份只作素材保存，绝不挂到 audio.src 上。失败只记诊断，不影响判定与回听。 */
    const bits = V.srcBits || AUDIO_CFG.recordBitDepth
    try {
      const fs24 = wx.getFileSystemManager()
      const p24 = (wx.env.USER_DATA_PATH || '') + '/ksst_vp_src_' + Date.now() + '_' + pcm.length + '.wav'
      const w24 = VP.pcmToWavAs(pcm, sr, bits)
      fs24.writeFileSync(p24, w24)
      let saved24 = ''
      try { saved24 = fs24.saveFileSync(p24) } catch (e) {}
      if (saved24) { try { fs24.unlink({ filePath: p24, fail: () => {} }) } catch (e) {} }
      V.wav24Path = saved24 || p24
      this._vpPlayDiag('素材 ' + bits + 'bit/' + sr + 'Hz ' + (w24.byteLength / 1024).toFixed(0) + 'KB 已存')
    } catch (e) { this._vpPlayDiag('原规格素材落盘失败：' + (e.message || e)) }
    try {
      const fs = wx.getFileSystemManager()
      const tmp = (wx.env.USER_DATA_PATH || '') + '/ksst_vp_play_' + Date.now() + '_' + pcm.length + '.wav'
      const wav = VP.pcmToWav(pcm, sr)
      fs.writeFileSync(tmp, wav)               /* ★ 不传 encoding：data 是 ArrayBuffer */
      /* 写后校验：头 4 字节 RIFF、8~12 字节 WAVE、文件长度相符 */
      const chk = fs.readFileSync(tmp)
      const dv = new DataView(chk)
      const tag = o => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1),
        dv.getUint8(o + 2), dv.getUint8(o + 3))
      if (chk.byteLength !== wav.byteLength || tag(0) !== 'RIFF' || tag(8) !== 'WAVE')
        throw new Error('wav 校验失败（长度 ' + chk.byteLength + '/' + wav.byteLength + '）')
      this._vpPlayDiag('wav ' + (wav.byteLength / 1024).toFixed(0) + 'KB 头校验通过')
      /* ★ 正式保存路径（不传第二参数由微信生成 wxfile://store 路径），
         真机音频组件对保存文件路径的兼容性优于直拼 USER_DATA_PATH。 */
      let saved = ''
      try { saved = fs.saveFileSync(tmp) } catch (e) { this._vpPlayDiag('saveFile 不可用，用临时路径') }
      V.playPath = saved || tmp
      V.playReady = true
      this._vpPlayDiag('音频就绪 ' + (saved ? 'saveFile' : 'USER_DATA_PATH'))
    } catch (e) {
      V.playPath = ''; V.playReady = false
      this._vpPlayDiag('写 wav 失败：' + (e.message || e))
    }
  },

  /* 播放/暂停：从当前游标那一刻起播，声音与频谱共用 audio.currentTime 唯一时间源 */
  onVpPlayToggle() {
    const V = this._vp, gen = V.gen
    this._vpAudioOption()
    if (!V.playPath || !V.playReady) {
      this._vpPlayDiag('音频未就绪，不能播放')
      wx.showToast({ title: '没有可播放的音频（看下方播放状态）', icon: 'none' }); return }
    if (V.playing) { this._vpPause(); return }
    const envMs = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    const startSec = V.cursor * envMs / 1000
    if (!V.audio) {
      /* ★ v49 短音频（≤20s）用 WebAudio 实现：官方建议短/频繁播放开启，
         绕开部分机型系统播放器对本地 wav 路径的兼容问题。 */
      let a
      try { a = wx.createInnerAudioContext({ useWebAudioImplement: true }) }
      catch (e) { a = wx.createInnerAudioContext() }
      a.obeyMuteSwitch = false
      a.volume = 1
      a.src = V.playPath
      a.onWaiting(() => this._vpPlayDiag('缓冲中'))
      a.onCanplay(() => { this._vpPlayDiag('可播放'); this._vpApplyPendingSeek() })
      a.onPlay(() => this._vpPlayDiag('正在播放'))
      a.onTimeUpdate(() => this._vpFollowAudio())
      a.onEnded(() => this._vpRewind())
      a.onError(r => {
        const msg = (r && (r.errMsg || r.errCode)) || '未知'
        this._vpPlayDiag('播放错误 ' + msg)
        wx.showToast({ title: '播放失败：' + msg, icon: 'none' })
        this._vpStopPlay(false)
      })
      V.audio = a
    }
    /* ★ v49 起播位置用官方 startTime 属性，不靠 play() 后 seek：
       旧版在 canplay/onPlay/120ms 里最多 seek 三次，播放启动瞬间反复 seek 会把
       音频引擎卡住，正是「点了播放但没声音」的高概率来源。
       从头播（startSec=0）完全不 seek。 */
    try { V.audio.startTime = startSec } catch (e) {}
    V.pendingSeek = startSec > 0.01 ? startSec : null
    V.pendingSeekAt = V.pendingSeek != null ? Date.now() : 0
    V.playStartMs = Date.now(); V.playStartSec = startSec
    V.followLastT = -1; V.followFlat = 0; V.followLocal = false
    this._vpPlayDiag('起播 ' + startSec.toFixed(2) + 's')
    try { V.audio.play() } catch (e) {
      V.pendingSeek = null; this._vpPlayDiag('play() 抛错：' + (e.message || e))
      wx.showToast({ title: '播放启动失败', icon: 'none' }); return }
    V.playing = true
    this.setData({ vpPlaying: true })
    if (V.playTimer) clearInterval(V.playTimer)
    V.playTimer = setInterval(() => this._vpFollowAudio(), 80)
    /* 仅非零起播时需要一次兜底 seek（startTime 在少数机型不生效） */
    if (V.pendingSeek != null) setTimeout(() => {
      if (!this._vpAlive(gen) || !V.playing) return
      this._vpApplyPendingSeek(true)
    }, 200)
    this._vpUpdateNow(V.cursor)
  },
  _vpApplyPendingSeek(force) {
    const V = this._vp
    if (V.pendingSeek == null) return
    /* ★ v72 护栏超时：真机 startTime/seek 不生效时，不能让 pendingSeek 永久卡住游标 */
    if (V.pendingSeekAt && Date.now() - V.pendingSeekAt > 800) {
      V.pendingSeek = null
      this._vpPlayDiag('起播 seek 超时，已按音频当前位置继续')
      return
    }
    if (!V.playing || !V.audio) { V.pendingSeek = null; return }
    try { V.audio.seek(V.pendingSeek) } catch (e) {}
    if (force || (V.audio.currentTime || 0) >= V.pendingSeek - 0.03) V.pendingSeek = null
  },

  /* 声音走到哪 → 游标、频谱、声波竖线、当前音诊断一起走到哪 */
  _vpFollowAudio() {
    const V = this._vp
    if (!V.playing || !V.audio || !V.fp || !this._vpAlive(V.gen)) return
    /* 从游标处起播期间不让未生效的 currentTime 把游标拉回 0；seek 生效即解除 */
    if (V.pendingSeek != null) {
      if ((V.audio.currentTime || 0) >= V.pendingSeek - 0.03) V.pendingSeek = null
      else if (V.pendingSeekAt && Date.now() - V.pendingSeekAt > 800) {
        V.pendingSeek = null
        this._vpPlayDiag('起播 seek 超时，已按音频当前位置继续')
      } else return
    }
    const envMs = V.cfg ? (V.cfg.ENV_MS || 20) : 20
    const n = V.fp.envelope ? V.fp.envelope.length : V.fp.rows.length
    let t = Number(V.audio.currentTime) || 0
    /* ★ v72 时间源自愈：部分机型 useWebAudioImplement + startTime 起播后
       currentTime 不推进（或 onTimeUpdate 不触发），旧版游标就永久冻结在起播秒数。
       连续 8 帧（约 640ms）读数不变就切本地单调时钟，声音继续播、秒数与频谱照样走。 */
    if (!V.followLocal) {
      if (isFinite(V.followLastT) && Math.abs(t - V.followLastT) < 0.001) V.followFlat++
      else V.followFlat = 0
      V.followLastT = t
      if (V.followFlat >= 8) {
        V.followLocal = true
        this._vpPlayDiag('音频时间源不推进，已切本地时钟（秒数不冻结）')
      }
    }
    if (V.followLocal) t = (V.playStartSec || 0) + (Date.now() - (V.playStartMs || Date.now())) / 1000
    const c = Math.max(0, Math.min(n - 1, Math.round(t * 1000 / envMs)))
    if (c !== V.cursor) {
      V.cursor = c
      this._vpRedraw()
      const txt = (c * envMs / 1000).toFixed(2) + 's'
      if (txt !== this.data.vpCursorText) this.setData({ vpCursorText: txt })
    }
    this._vpUpdateNow(c)
  },

  /* 实时初步诊断：这一瞬落在第几个字、是否符合标注唱法 */
  _vpUpdateNow(c) {
    const V = this._vp
    if (!V.cfg || !V.fp) return
    const envMs = V.cfg.ENV_MS || 20, t = c * envMs
    const notes = (V.analysis || {}).notes || []
    let n = null
    for (let i = 0; i < notes.length; i++) if (t >= notes[i].t0 && t < notes[i].t1) { n = notes[i]; break }
    let txt
    if (!n) txt = '音间 / 静音（不参与唱法判定）'
    else {
      const vt = VOICE_TYPES[this.data.vpTypeIdx] || VOICE_TYPES[0]
      const tend = voiceTendency(n.feat, vt)
      txt = '第' + (n.idx + 1) + '字 (' + (n.dur / 1000).toFixed(2) + 's) · ' +
        (tend.head || '') + (tend.ok ? '｜符合' + vt.label : '｜⚠ 偏离')
    }
    if (txt !== this.data.vpNowText) this.setData({ vpNowText: txt })
  },

  _vpPause() {
    const V = this._vp
    if (V.playTimer) { clearInterval(V.playTimer); V.playTimer = null }
    if (V.audio) { try { V.audio.pause() } catch (e) {} }
    V.playing = false; V.pendingSeek = null
    V.followLocal = false; V.followFlat = 0; V.followLastT = -1
    this.setData({ vpPlaying: false })
  },
  /* ★ v48 播放完自动回到一开始：游标/频谱截面/声波红竖线/当前音诊断全归零，
     按钮复位，audio.stop() 把 currentTime 归零，下次点「▶」从头播。 */
  _vpRewind() {
    const V = this._vp
    this._vpStopPlay(false)
    this._vpPlayDiag('播放完，已回到 0.00s')
    V.cursor = 0; V.pendingSeek = null
    const gen = V.gen
    this.setData({ vpCursor: 0, vpCursorText: '0.00s' }, () => {
      if (!this._vpAlive(gen)) return
      this._vpRedraw(); this._vpUpdateNow(0)
    })
  },
  _vpStopPlay(destroy) {
    const V = this._vp
    if (V.playTimer) { clearInterval(V.playTimer); V.playTimer = null }
    if (V.audio) {
      try { V.audio.stop() } catch (e) {}
      /* ★ v72：清播放引用不能挂在 if(V.audio) 里——分析完还没点过播放时 audio 为 null，
         旧版会把 playReady/playPath 留着，形成「界面清了、音频还可播」的混合态。 */
      if (destroy) { try { V.audio.destroy() } catch (e) {} V.audio = null }
    }
    if (destroy) { V.playPath = ''; V.playReady = false }
    V.playing = false; V.pendingSeek = null; V.pendingSeekAt = 0
    V.followLocal = false; V.followFlat = 0; V.followLastT = -1
    if (this.data && this.data.vpPlaying) this.setData({ vpPlaying: false })
  },

  /* 公共：离线逐帧算谱 → 本地写 xlsx */
  _vpAnalyze(pcm, sr) {
    const V = this._vp
    const gen = ++V.gen              /* ★ v50 代次令牌：作废上一句的全部在途回调 */
    /* ★ v72 基准采集模式一次性消费：入口快照并立刻清空，回调只读 baseKey。
       v65~v71 在 40ms 回调里读 V.baseMode，且 _vpSaveTypeBaseline 失败分支不清它，
       导致「基准采集失败 → 下一句正式录音仍被吞进基准采集」→ 频谱卡不出、进度条冻结。 */
    const baseKey = V.baseMode || null
    V.baseMode = null
    V.busy = true
    this.setData({ vpBusy: true, vpStage: 'analyzing', vpHint: '逐帧 FFT 中…' })
    const that = this
    setTimeout(() => {
      if (gen !== V.gen) return
      try {
        /* ★ v77 逐句规格：解码/录音时已识别 sr 与 bits，这里直接用，不重采样不改位深。
           cfg 的 F_MAX=sr/2、BIN_HZ=sr/FFT_N 随素材变，谱矩阵/包络/噪底/切字/砖墙/
           回听 wav/素材 wav 全部吃同一规格，绝不出现「分析 48k、回听 44.1k」。 */
        V.srcBits = V.srcBits || AUDIO_CFG.recordBitDepth
        const cfg = that._vpCfg(sr, V.srcBits)
        const sig = pcm
        /* ★ v60 原始 PCM 留一份：切换开关时从原始重算，不叠两次滤波。
           v77 存的就是素材原生 PCM，开关重算时 resampleTo 恒为 no-op。 */
        V.rawPcm = sig; V.rawSr = sr
        /* ★ v64 联动有效性统一裁决：上传/校准不稳/未连接一律不联动，
           防止上一句内录的 lagMs 残留到这一句（代次令牌只管回调，不管字段）。 */
        V.beltLagUse = (V.srcKind === 'record' && V.beltCalOk && that.data.connected &&
          isFinite(V.beltLagMs)) ? V.beltLagMs : null
        /* ★ v60 砖墙 40Hz 是「分析前统一预处理」：开关打开时，
           谱矩阵 / 20ms 包络 / 噪底画像 / 切句 / F0 / 回听 wav 全部吃同一份砖墙后 PCM。
           零相位且 ≥80Hz 严格不动，所以差异只来自真实存在的 <40Hz 低频干扰。 */
        const anPcm = that.data.vpHpOn ? VP.brickWall40(sig, cfg.SR, AUDIO_CFG.brickHz) : sig
        /* ★ v43 先落一份本地 wav，供主页面「▶」回听（与判定同源）；
           v77 另落一份【原生位深/采样率】素材 wav，与桌面导出器 v1.1 口径一致。 */
        that._vpPreparePlay(anPcm, cfg.SR)
        const fp = VP.buildFingerprint(anPcm, cfg.SR,
          { spectrumAt: spectrumAt, logSpectrum: logSpectrum, cfg: cfg })
        V.fp = fp; V.cfg = cfg
        const N = fp.noise || {}
        const nTxt = '采集质量：噪底 ' + (N.floorDb !== undefined ? N.floorDb + 'dB' : '未测') +
          ' · 峰值 SNR ' + (N.snrDb !== undefined ? N.snrDb + 'dB' : '未测') +
          (N.snrDb !== undefined && N.snrDb < VOICE_MODEL.evidence.snrMinDb
            ? '（⚠ 偏低，低 SNR 音已降权）' : '（质量门通过）') +
          (that.data.vpHpOn ? ' · 砖墙40Hz低切开（分析+回听）' : ' · 砖墙40Hz低切关（原始PCM）') +
          (that._recOpts().audioMode ? ' · 系统 3A 已关闭(audioMode:recording)'
            : ' · 系统 3A 未关闭(基础库<3.17.3，建议升级)')
        that.setData({ vpNoiseText: nTxt })
        that.setData({ vpInfo: (fp.durMs / 1000).toFixed(1) + 's · ' + fp.nFrames + ' 帧 × ' + fp.bins + ' 频带 · ' +
            cfg.SR + 'Hz / ' + cfg.BITS + 'bit' + (V.specGuessed ? '（裸PCM假设）' : '（原生规格）'),
          vpHint: '分析完成，正在识别唱法…' })
        /* ★ v65 基准采集模式：复用同一条解码/录制/砖墙/FFT/切字链路，
           但不做正式识别、不写 xlsx、不关弹窗，方便连续采完四类。 */
        if (baseKey) that._vpSaveTypeBaseline(baseKey, fp, cfg, gen)
        else { that._vpRecognize(fp, cfg); that._vpExportLocal(fp, cfg) }
      } catch (e) {
        V.busy = false
        /* ★ v72 基准链路抛错也要清场，不能把 vpStage 停在 analyzing */
        if (baseKey) that._vpClearBaseCapture(gen)
        that._vpFail('分析失败：' + (e.message || e))
      }
    }, 40)
  },

  _vpExportLocal(fp, cfg) {
    const V = this._vp, gen = V.gen
    /* ★ v57 入口守卫：重置后残留回调不能再拿 null 的 cfg 去算 bandTable */
    if (!this._vpAlive(gen) || gen !== this._vp.gen) return
    const bt = VP.bandTable(cfg)
    /* ★ v87 声学画像：buildFingerprint 已顺带算好，这里只读不改判定链路 */
    const P = { ap: fp.profile || { vibrato: { rate: 0, extent: 0, regular: 0, present: false },
      attackMs: 0 }, ev: { style: '', agree: [], against: [] } }
    try { P.ev = VP.apStyleEvidence(fp.profile, this.data.vpTypes[this.data.vpTypeIdx] || '') } catch (e) {}
    const subject = this.data.subject || 'unknown'
    const type = this.data.vpTypes[this.data.vpTypeIdx] || ''
    const R = V.rec || {}
    const meta = [
      ['subject（受试者）', subject], ['voiceType（唱法标签/最终）', type],
      ['recognized（识别结果）', R.result || ''], ['recognizedWhy（识别依据）', R.why || ''],
      ['correctFrom（纠正前标注）', R.correctedFrom || ''], ['correctAction（纠错动作）', R.action || ''],
      ['devSegs（偏离时段数）', R.devIssues ? R.devIssues.length : 0],
      ['notesPerSec（唱句速度, 字/秒）', Number((R.nps || 0).toFixed(3))],
      ['noteCount（检出字数）', R.noteCount || 0],
      ['medianNoteMs（中位字长）', R.medDur || 0],
      /* ★ v61 字边界分层：记录本句拆字与漂移，供日后分组定标 */
      ['syll_split_n（音层拆出的字界数）', (V.analysis && V.analysis.syll || {}).splitCount || 0],
      ['syll_cue_n（字边界线索数）', (V.analysis && V.analysis.syll || {}).cueCount || 0],
      ['syll_drift_n（字内倾向漂移数）', (V.analysis && V.analysis.syll || {}).driftCount || 0],
      ['syll_min_ms', SYLL.minMs], ['syll_dip_ratio', SYLL.dipRatio],
      ['syll_air_delta', SYLL.airDelta], ['syll_air_max', SYLL.airMax],
      ['syll_cent_jump', SYLL.centJump],
      ['syll_edge_ms', SYLL.edgeMs],
      ['syll_note', 'v61 字边界=20ms能量谷+谱形变化佐证（归一化dB谱，单纯音量抖动不触发）；起音窗从浊音起始，字首辅音走 ONSET_CONSONANT_MASKED；字边界≠唱法边界，另给字内漂移提示；阈值需自行采标定'],
      ['envStep_ms（声波包络窗）', cfg.ENV_MS || 20],
      /* ★ v44 三维度判定口径与可复现性字段（不改变三 sheet 结构） */
      ['rule_onset', ((VOICE_TYPES[this.data.vpTypeIdx] || {}).rule || {}).onset],
      ['onset_axis', VOICE_MODEL.onset.values.join('/') + '（严格三类，无第四种）'],
      ['onset_labels', 'HARD=硬起音 / ASPIRATE=软起音 / BALANCED=舒起音（simultaneous onset）'],
      ['onset_reject_note', 'ONSET_TRANSITION / ONSET_CONSONANT_MASKED / UNKNOWN 是不可判定原因，不是起音类型'],
      ['rule_fold', ((VOICE_TYPES[this.data.vpTypeIdx] || {}).rule || {}).fold],
      ['rule_larynx', (((VOICE_TYPES[this.data.vpTypeIdx] || {}).rule || {}).larynx || 'none') + '（C级,仅倾向）'],
      ['fold_axis', VOICE_MODEL.fold.values.join('/') + '（v63 厚/薄二值轴；stiff 为薄模式显示标签，不进判别）'],
      ['fold_stiff_def', VOICE_MODEL.fold.stiffLabel],
      ['fold_f0_role', '仅 20Hz 分层索引 + 175Hz 证据权重支点；不进 ok / 不进声带轴 / 不进句级投票'],
      /* ★ v64 假声专项气息联动（强佐证，只升置信度） */
      ['belt_link_role', BELT_LINK.role],
      ['belt_link_def', BELT_LINK.def],
      ['belt_link_note', BELT_LINK.note],
      ['belt_link_zthresh', BELT_LINK.zThresh],
      ['belt_link_align_tol_ms', BELT_LINK.alignTolMs],
      ['belt_link_lag_ms', (V.beltLink && V.beltLink.linked) ? Number((V.beltLink.lagMs || 0).toFixed(1)) : 'none'],
      ['belt_link_z_ref', (V.beltLink && V.beltLink.linked) ? V.beltLink.zRef : 'none'],
      ['belt_link_aligned_words', V.beltLink ? V.beltLink.alignedCount : 0],
      ['belt_link_reason', V.beltLink ? (V.beltLink.reason || 'ok') : 'none'],
      ['belt_cross_agree', (V.beltCross || {}).agree || 0],
      ['belt_cross_supported', (V.beltCross || {}).supported || 0],
      ['belt_cross_belt_only', (V.beltCross || {}).belt_only || 0],
      /* ★ v65 四类个人基准（可选） */
      ['type_base_role', TYPE_BASE.role],
      ['type_base_def', TYPE_BASE.def],
      ['type_base_note', TYPE_BASE.note],
      ['type_base_vote_weight', (V.evidence && V.evidence.typeBasePct !== undefined)
        ? V.evidence.typeBasePct / 100 : TYPE_BASE.voteWeight],
      ['type_base_rule_pct', 100 - ((V.evidence && V.evidence.typeBasePct !== undefined)
        ? V.evidence.typeBasePct : Math.round(TYPE_BASE.voteWeight * 100))],
      ['type_base_weight_mode', TYPE_BASE.weightNote],
      ['type_base_weight_note', 'v66：基准为刻意「说标准的一二三」，标准度高，典型度与规则匹配率平权 50/50；再高会压过规则票数'],
      ['type_base_zspan', TYPE_BASE.zSpan],
      ['type_base_enabled', !!(V.evidence && V.evidence.typeBaseUsed)],
      ['type_base_types', (VOICE_CTX.typeBase && VOICE_CTX.typeBase.types)
        ? VOICE_TYPES.filter(v => (VOICE_CTX.typeBase.types[v.key] || {}).words >= TYPE_BASE.minWords)
            .map(v => v.label).join('/') || 'none' : 'none'],
      ['type_base_aff_rate_best', (V.evidence && V.evidence.affRate !== undefined) ? V.evidence.affRate : 0],
      ['type_base_status', this._vpBaseStatusText()],
      ['type_base_cloud_name', (() => { try { return wx.getStorageSync(CLOUD_BASE.nameKey) || '' } catch (e) { return '' } })()],
      ['type_base_cloud_note', CLOUD_BASE.note + '；' + CLOUD_BASE.fallback],
      ['type_base_cloud_payload', CLOUD_BASE.payloadFields.join(',')],
      ['type_base_cloud_feature_def', typeBaseFingerprint()],
      ['type_base_cloud_mismatch', this.data.vpCloudMismatch || ''],
      ['type_base_cloud_via', this._vp.cloudFn === false ? '客户端直连降级' : '云函数 ksstTypeBase'],
      ['judge_version', VOICE_MODEL.version + '-fold3-airproxy-evidence-denoise-logskew-onset3-bins1280-gamma095-bins3072-brick40-syll-fold2-nof0-beltlink-typebase-wslider-live-cloudbase-payload70-fn-stuckfix-chip3-mark-sep-48k24b-nativesr'],
      /* ★ v56 密度重分配：谱矩阵列数 = 6 + log_bins，旧表按 log_bins/log_gamma/judge_version 分组 */
      ['log_bins', cfg.BINS],
      ['log_gamma', AUDIO_CFG.LOG_GAMMA],
      ['log_axis_def', 'γ型：每octave频带数∝f^-γ，f(k)=[F_MIN^-γ-(k/K)(F_MIN^-γ-F_MAX^-γ)]^(-1/γ)'],
      ['log_bins_note', 'v56 低频再×5/高频÷5（重分配，非全局加密）；回退：LOG_GAMMA=0 且 LOG_BINS=1280'],
      /* ★ v53 对数采样口径：低频密化 + 低频插值去锯齿。
         谱矩阵数值与 v36~v52 不同口径，合并旧表必须按本字段分组或重算。 */
      ['log_skew', AUDIO_CFG.LOG_SKEW],
      ['log_band_def', 'u=(k/K)^skew；低频密/高频疏；带窄于 FFT bin 时线性插值，否则带内取峰'],
      ['fft_bin_hz', Number((cfg.SR / cfg.FFT_N).toFixed(3))],
      ['log_band_note', '低频锯齿源于多个对数带重复同一 FFT bin 的台阶，插值后连续过渡；高频仍取峰不漏窄谐波'],
      /* ★ v52/v60 采集降噪口径：系统 3A 已关；砖墙 40Hz 由开关统一预处理；
         噪底画像只记录/提示/降权，不改谱矩阵列 */
      ['audioMode', (this._recOpts().audioMode || 'not-supported(基础库<3.17.3)')],
      ['denoise_note', '关掉系统 AEC/NS/AGC：NS 改写噪底代理与 HNR，AGC 抬静音底噪并模糊起音，降噪会侵蚀 500Hz-2kHz 高次谐波'],
      ['noise_floor_db', (V.fp && V.fp.noise || {}).floorDb || ''],
      ['peak_snr_db', (V.fp && V.fp.noise || {}).snrDb || ''],
      ['silent_ratio', (V.fp && V.fp.noise || {}).silentRatio || ''],
      ['noise_profile_usable', (V.fp && V.fp.noise || {}).usable ? 1 : 0],
      ['brickwall_hz', this.data.vpHpOn ? AUDIO_CFG.brickHz : 0],
      ['brickwall_note', 'v60 砖墙 40Hz 零相位高通：开=分析与回听统一预处理（≥80Hz 严格不动），关=原始PCM；开/关为两套口径，按 brickwall_hz 分组，不能混算'],
      ['brickwall_edge_note', '整段频域滤波属周期卷积，首尾已有 150ms raised-cosine 淡入淡出压边缘瞬态；建议录音开头留 0.2s 静音'],
      ['snr_min_db', VOICE_MODEL.evidence.snrMinDb + '（需自行采标定，文献约 10dB 时 HNR 开始受噪声影响）'],
      ['snr_penalty', VOICE_MODEL.evidence.snrPenalty + '（只调句级投票权重，不改 judge ok）'],
      /* ★ v51 选填元数据：只做日后分层检验的分组变量，绝不进入 judge() */
      ['gender（性别, 选填, 不参与判定）', this.data.vpGender || ''],
      ['voicePart（声部/音域, 选填, 不参与判定）', this.data.vpVoicePart || ''],
      ['metadata_note', '性别/声部用于检验 κ 是否跨组下降与阈值是否需分叉；二值标签不覆盖声部/变声期/激素治疗后嗓音，故不参与运行时判定'],
      /* ★ v51 证据分配口径与标注预算线索（主动学习：按边界/低覆盖优先标注） */
      ['evidence_mode', VOICE_MODEL.evidence.mode],
      ['evidence_strength', (V.evidence || {}).strength || 0],
      ['evidence_coverage', (V.evidence || {}).coverage || 0],
      ['evidence_margin', (V.evidence || {}).margin || 0],
      ['abstained', (V.evidence || {}).abstained ? 1 : 0],
      ['boundary_sample', (V.evidence || {}).boundary ? 1 : 0],
      ['fold_f0_pivot_hz', VOICE_MODEL.evidence.foldF0PivotHz + '（需自行采标定）'],
      ['fold_weight_mode', 'F0 条件权重：低F0等权，高F0降H1-H2/升H1-A3与alpha（Iseli 2007）'],
      ['vote_cfg', JSON.stringify(VOICE_MODEL.evidence.vote) + '（需自行采标定）'],
      /* ★ v47 气流代理口径与可复现性字段（不改变三 sheet 结构） */
      ['airflow_proxy_def', VOICE_MODEL.airflow.def],
      ['airflow_level', VOICE_MODEL.airflow.level + '级；' + VOICE_MODEL.airflow.role],
      ['airflow_gate_ms', JSON.stringify(VOICE_MODEL.airflow.gateMs) + '（需自行采标定）'],
      ['airflow_bin_hz', VOICE_MODEL.airflow.binHz + '（F0 分层近似同元音，端侧无元音识别）'],
      ['airflow_z_thresh', VOICE_MODEL.airflow.zThresh + '（需自行采标定）'],
      ['airflow_dist', JSON.stringify((V.dim && V.dim.air) || {})],
      ['airflow_note', '高气流是 Stiff 构型的漏气佐证，非纵向刚度因果指纹；与薄谱形共线，不重复计权'],
      ['baseline_id', (V.dim && V.dim.calibrated) ? 'personal:ksst_voice_baseline' : 'within-utterance'],
      ['window_cfg', 'steady=中间60%; onset=首超噪底帧起按周期数延展<=300ms; 护栏带弃用'],
      ['onset_dist', JSON.stringify((V.dim && V.dim.onset) || {})],
      ['thick_dist', JSON.stringify((V.dim && V.dim.thick) || {})],
      ['larynx_proxy_dist', JSON.stringify((V.dim && V.dim.larynx) || {})],
      ['stiff_count', ((V.dim && V.dim.thick) || {}).STIFF || 0],
      ['reject_count', (V.dim && V.dim.rejectN) || 0],
      ['alpha_ratio_def', '50-1000Hz 平均dB − 1-5000Hz 平均dB（GeMAPS）'],
      ['h1a3_def', '80-300Hz 平均dB − 2.5-3.5kHz 平均dB（带代理）'],
      ['gain24_def', '2-4kHz 平均dB − 0.5-2kHz 平均dB'],
      ['larynx_proxy_def', '谱质心/2-4kHz增益/元音空间，C级不可归因喉位'],
      ['note（备注）', this.data.vpNote || ''], ['source（来源）', '腰带页 · 唱法识别'],
      ['sampleRate', cfg.SR], ['fftN', cfg.FFT_N], ['step_ms', cfg.STEP_MS],
      /* ★ v77 原生规格：逐句从素材识别，与桌面频谱导出器 v1.1 同思路，按这些字段分组 */
      ['bit_depth', cfg.BITS], ['source_bit_depth', V.srcBits || 0],
      ['native_spec', cfg.BITS + 'bit / ' + cfg.SR + 'Hz / F_MAX=' + cfg.F_MAX + 'Hz / binHz=' + Number(cfg.BIN_HZ.toFixed(4))],
      ['spec_guessed', V.specGuessed ? 1 : 0],
      ['bit_depth_note', '自动识别素材原生规格：wx 录音帧固定 16bit/48k；上传 wav 读 fmt 块的 sr 与 bits（16/24/32bit int 或 32bit float）；裸 .pcm 无头只能假设 16bit/48k 并标 spec_guessed=1。全程不重采样、不改位深，分析内部 Float32'],
      ['wav24_path', V.wav24Path || ''],
      ['wav24_note', '本句同款【原生位深/采样率】素材 wav（与判定同源 PCM）；回听播放器仍用 16bit wav 规避真机兼容风险'],
      ['fft_bin_hz_v77', Number(cfg.BIN_HZ.toFixed(4))],
      ['audio_spec_note', 'v77 按素材原生 sr/位深分析：F_MAX=sr/2、binHz=sr/2048 随文件变；不同规格谱矩阵不能混算，按 sampleRate/fMax_Hz/fft_bin_hz_v77 分组'],
      ['fMin_Hz', cfg.F_MIN], ['fMax_Hz', cfg.F_MAX], ['bins', cfg.BINS],
      ['dbFloor', cfg.DB_FLOOR], ['frames', fp.nFrames],
      ['duration_s', fp.nFrames * cfg.STEP_MS / 1000], ['exportAt', new Date().toISOString()],
      /* ★ v87 声学画像（旁路佐证）：只往「元数据」sheet 加行，不动频谱矩阵列与三 sheet 结构。
         CPP 为倒谱周期性代理，量级与 Praat CPPS 不同，不套临床阈值。 */
      ['acoustic_profile_v87', '声学画像·旁路佐证（不进 judge / 不改判定式 / 不改谱矩阵列）'],
      ['ap_cpp_proxy', Number((P.ap.cpp || 0).toFixed(3))],
      ['ap_spr_db', Number((P.ap.spr || 0).toFixed(3))],
      ['ap_hammarberg_db', Number((P.ap.hamm || 0).toFixed(3))],
      ['ap_alpha_ratio_db', Number((P.ap.alpha || 0).toFixed(3))],
      ['ap_h1a3_proxy_db', Number((P.ap.h1a3 || 0).toFixed(3))],
      ['ap_h1h2_db', Number((P.ap.h12 || 0).toFixed(3))],
      ['ap_tilt_db_per_oct', Number((P.ap.tiltOct || 0).toFixed(3))],
      ['ap_centroid_over_f0', Number((P.ap.centroidN || 0).toFixed(3))],
      ['ap_rolloff85_hz', Number((P.ap.rolloff || 0).toFixed(1))],
      ['ap_flatness', Number((P.ap.flatness || 0).toFixed(5))],
      ['ap_entropy', Number((P.ap.entropy || 0).toFixed(5))],
      ['ap_flux', Number((P.ap.flux || 0).toFixed(4))],
      ['ap_skewness', Number((P.ap.skew || 0).toFixed(4))],
      ['ap_kurtosis', Number((P.ap.kurt || 0).toFixed(4))],
      ['ap_ltas_sf_db', Number((P.ap.ltasSf || 0).toFixed(3))],
      ['ap_attack_ms', P.ap.attackMs || 0],
      ['ap_vibrato_rate_hz', Number((P.ap.vibrato.rate || 0).toFixed(3))],
      ['ap_vibrato_extent_cent', Number((P.ap.vibrato.extent || 0).toFixed(1))],
      ['ap_vibrato_regular', Number((P.ap.vibrato.regular || 0).toFixed(3))],
      ['ap_vibrato_present', P.ap.vibrato.present ? 1 : 0],
      ['ap_style_evidence', P.ev.style ? ('与【' + P.ev.style + '】方向一致：' +
        (P.ev.agree.join(' / ') || '—') + '；不一致：' + (P.ev.against.join(' / ') || '—')) : '未匹配唱法方向表'],
      ['ap_note', '参考 Praat/ADSV CPP、GeMAPS(Alpha/Hammarberg/H1−A3/斜率)、Sundberg 歌手共振峰与 SPR、Omori SPR、Sundberg/Nix 颤音、LTAS、COG/偏度/峰度；全部为相对量或代理，阈值需自行采标定；不同规格按原生 sr/位深分组']
    ]
    const m1 = [['time_s', 'rms', 'f0_hz', 'h1h2_db', 'tilt_db', 'harm'].concat(bt.map(b => b.label))]
    fp.rows.forEach(r => {
      const a = String(r).split('|'), q = a.length > 6 ? a[6].split(',') : []
      m1.push([Number(a[0] || 0), Number(a[1] || 0), Number(a[2] || 0),
        Number(a[3] || 0), Number(a[4] || 0), Number(a[5] || 0)].concat(q.map(v => Number(v) / 10)))
    })
    const m2 = [['字段', '值']]
    meta.forEach(x => m2.push([x[0], x[1] == null ? '' : x[1]]))
    const m3 = [['band', 'lo_Hz', 'hi_Hz', 'center_Hz']]
    bt.forEach(b => m3.push([b.label, Number(b.lo.toFixed(2)), Number(b.hi.toFixed(2)), Number(b.center.toFixed(2))]))

    let buf
    try { buf = VP.buildXlsx([
      { name: '频谱矩阵', rows: m1 }, { name: '元数据', rows: m2 }, { name: '频带频率表', rows: m3 }]) }
    catch (e) { if (!this._vpAlive(gen)) return; V.busy = false; this._vpFail('本地 xlsx 生成失败：' + (e.message || e)); return }

    const safe = ('voiceprint_' + subject + '_' + (type || 'none'))
      .replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 60)
    const path = wx.env.USER_DATA_PATH + '/' + safe + '_' + Date.now() + '.xlsx'
    wx.getFileSystemManager().writeFile({
      filePath: path, data: buf,
      success: () => {
        if (!this._vpAlive(gen)) return
        V.busy = false; V.localPath = path
        this.setData({ vpBusy: false, vpStage: 'done',
          vpLocalSize: (buf.byteLength / 1024 / 1024).toFixed(2) + ' MB',
          vpHint: '✅ Excel 已在本地生成（未联网）。点「打开 Excel」查看 / 转发到电脑' })
      },
      fail: e => { if (!this._vpAlive(gen)) return; V.busy = false; this._vpFail('写本地文件失败：' + (e.errMsg || '')) }
    })
  },
  /* ═══════════════════ v37 识别 + 纠错 ═══════════════════
     直接用 _vpExportLocal 已经算好的紧凑谱矩阵（fp.rows），不重跑 FFT。
     四类各算「有声帧中落在参考区间的比例」→ 最高分即识别结果；
     与老师标注不一致时给一键纠正 / 人工保持，最终标签写进 Excel 元数据。 */

  _vpFrames(fp) {
    let rmsMax = 1e-9
    const arr = fp.rows.map(r => {
      const a = String(r).split('|')
      const feat = { f0: Number(a[2]), h12: Number(a[3]), tilt: Number(a[4]), harm: Number(a[5]) }
      const rms = Number(a[1])
      if (rms > rmsMax) rmsMax = rms
      return { t: Number(a[0]) * 1000, rms: rms, feat: feat }
    })
    arr.forEach(f => { f.voiced = f.rms > rmsMax * 0.032 })
    return arr
  },

  /* ★ v42 按音识别：不再按固定 0.1s 帧逐段打分，而是先估速度、
     再把整句切成若干个「音」，每个音取稳态特征判定。 */
  /* ★ v87 声学画像展示文本：旁路佐证，不进 judge()、不改识别结果 */
  _vpAcousticText(fp) {
    const p = fp && fp.profile
    if (!p || !p.n) return ''
    const lab = this.data.vpTypes[this.data.vpTypeIdx] || ''
    try { return VP.apTextOf(p, VP.apStyleEvidence(p, lab)) } catch (e) { return '' }
  },
  _vpRecognize(fp, cfg) {
    const V = this._vp
    this._vpStopPlay(false)
    const an = analyzeNotes(fp.rows, cfg.STEP_MS, cfg.ENV_MS || 20, fp.envelope, fp.noise, cfg)
    const notes = an.notes
    V.analysis = an
    /* ★ v44 判定上下文：句内锚点 / 个人基线 / 「坚硬」口径 */
    let bl = null
    try { bl = wx.getStorageSync('ksst_voice_baseline') || null } catch (e) {}
    /* ★ v64 逐字腹压速率 → z 分数，挂到 feat 上（judge 历史签名零改动即可消费） */
    const belt = beltLinkOf(notes, this._frames, V.beltT0 || 0, V.beltLagUse,
      this._ampRef || 0, bl)
    V.beltLink = belt
    notes.forEach(n => {
      const b = belt.byIdx[n.idx]
      if (b) { n.feat.beltSlope = b.slope; n.feat.beltZ = b.z; n.feat.beltAligned = b.aligned }
    })
    /* ★ v65 四类基准：按类加载；未采任何一类时 tb=null，全链路零行为变化 */
    const tb = loadTypeBaseline()
    VOICE_CTX = { notes: notes, baseline: bl, calibrated: !!(bl && bl.anchors),
      vtIdx: this.data.vpTypeIdx, belt: belt, typeBase: tb }
    /* ★ v61 字内漂移在 VOICE_CTX 就绪后按同一口径复算（judge 要用句内锚点） */
    const vtD = VOICE_TYPES[this.data.vpTypeIdx] || VOICE_TYPES[0]
    const drift = notes.filter(n => n.halves && n.halves.length === 2).map(n => {
      const j1 = judge(n.halves[0], vtD), j2 = judge(n.halves[1], vtD)
      const a = j1.dims && j1.dims.thick, b = j2.dims && j2.dims.thick
      return (a && b && a !== b && a !== 'UNKNOWN' && b !== 'UNKNOWN')
        ? { idx: n.idx, t0: n.t0, t1: n.t1, from: a, to: b } : null
    }).filter(Boolean)
    if (an.syll) { an.syll.drift = drift; an.syll.driftCount = drift.length }
    const driftTxt = drift.length
      ? ('⚠ 本句内检测到 ' + drift.length + ' 处字内倾向漂移（字边界≠唱法边界；' +
         drift.slice(0, 3).map(d => (d.t0 / 1000).toFixed(1) + '~' + (d.t1 / 1000).toFixed(1) +
           's ' + d.from + '→' + d.to).join('、') + '）')
      : '本句未检出字内倾向漂移（按字分析成立）'
    const syllTxt = an.syll && an.syll.splitCount
      ? ('字边界：由能量谷+谱线索从 ' + (notes.length - an.syll.splitCount) + ' 个音层拆出 ' +
         an.syll.splitCount + ' 处字界 → 共 ' + notes.length + ' 个字')
      : '字边界：未检出额外字界（音层=字层）'
    if (notes.length < 2) {
      V.rec = { result: '倾向不明', why: '有效字不足', scores: [], devIssues: [],
        correctedFrom: '', action: '未识别', nps: an.nps, medDur: an.medDur, noteCount: notes.length }
      this.setData({ vpRecText: '识别：倾向不明（有效字不足 / 没检测到唱出的字）', vpRecWhy: '',
        vpConflict: false, vpRecIdx: -1, vpDevIssues: [], vpAction: '未识别',
        vpSpecOn: false, vpDevBars: [], vpSpeedText: '', vpModal: false, vpEvidenceText: '',
        vpSyllText: '', vpDriftText: '', vpAcousticText: this._vpAcousticText(fp),
        vpBeltText: belt.linked ? ('气息联动：' + (V.beltAlignText || '') + '（本句无有效字，强佐证不生效）')
          : ('气息未联动：' + (belt.reason || '有效字不足')),
        vpTypeBaseText: this._vpBaseStatusText(),
        vpDimsText: '', vpRejectText: '',
        vpSpecInfoText: '', vpSpecDevText: '',
        vpHint: '分析完成：没检测到足够的唱段，弹窗已自动关闭' })
      return
    }
    /* ★ v51 证据分配投票：先一次算每音权重（与类别无关），四类共用；
       低质量/起音无效/气流污染的音降权，不再「一音一票等权」把整句带偏。 */
    const E = VOICE_MODEL.evidence
    /* ★ v67 滑条权重：0=完全按规则，1=只按基准。未采任何基准时公式自动退化为纯规则。 */
    const w = Math.max(0, Math.min(1, (this.data.vpBaseWeightPct || 0) / 100))
    const weights = notes.map(noteWeight)
    const wSum = weights.reduce((a, b) => a + b, 0) || 1
    /* ★ v65 类内典型度：只对【已采该类基准】的字算，按同一组证据权重加权。
       不采基准 → aff 全部为 null → score 恒等于 rate，排序与 v64 完全一致。 */
    const affOf = (n, vt) => tb && tb.types[vt.key] ? typeAffinity(n.feat, vt.key, tb) : null
    /* ★ 一类都没采时 score 严格等于 rate，保证与 v64 逐值同行为（不只是排序相同） */
    const tbActive = !!(tb && tb.types && Object.keys(tb.types).length)
    /* ★ v68 单一真源：权重相关派生量全在这里算，_vpRecognize 与实时滑条共用，
       保证「拖动中看到的结论」与「松手后写进 Excel 的结论」逐值一致。 */
    const marked = this.data.vpTypes[this.data.vpTypeIdx] || ''
    const R = this._vpRankCore(notes, weights, wSum, E, tb, tbActive, affOf, w, marked)
    const scores = R.scores, best = R.best, weak = R.weak,
      conflict = R.conflict, result = R.result, why = R.why, evTxt = R.evTxt
    V.evidence = R.evidence
    /* ★ v68 实时滑条缓存：只存权重无关的中间量；拖动时不再重跑 analyzeNotes / judge 分布 /
       字边界 / 腰带映射（那部分约百万次级循环，会卡），也不重初始化画布。 */
    V.rankCache = { notes: notes, weights: weights, wSum: wSum, E: E,
      tb: tb, tbActive: tbActive, affOf: affOf, marked: marked }
    const vt = VOICE_TYPES[this.data.vpTypeIdx] || VOICE_TYPES[0]
    const devIssues = devIssuesOfNotes(notes, vt)
    /* ★ v65 主页面四类基准常驻行：未采也写明不采可正常判定 */
    const typeBaseTxt = this._vpTypeBaseTextOf(scores, tb)
    /* ★ v44 三维度分布 + 拒绝态统计，写进主页面结论与 Excel 元数据 */
    const dim = { HARD: 0, BALANCED: 0, ASPIRATE: 0, ONSET_TRANSITION: 0,
      ONSET_CONSONANT_MASKED: 0, UNKNOWN: 0 }
    const tk = { THICK: 0, THIN: 0, STIFF: 0, OVERLAP: 0 }
    const ly = { HIGH: 0, NEUTRAL: 0, LOW: 0, UNKNOWN: 0 }
    let rejectN = 0, airN = 0, airBad = 0, airZSum = 0
    notes.forEach(n => {
      const j = judge(n.feat, vt)
      if (dim[j.dims.onset] !== undefined) dim[j.dims.onset]++
      if (tk[j.dims.thick] !== undefined) tk[j.dims.thick]++
      if (ly[j.dims.larynx] !== undefined) ly[j.dims.larynx]++
      if (j.reason) rejectN++
      if (j.air && j.air.available) { airN++; airZSum += j.air.z }
      if (j.air && !j.air.gated) airBad++
    })
    V.dim = { onset: dim, thick: tk, larynx: ly, rejectN: rejectN,
      calibrated: VOICE_CTX.calibrated,
      air: { available: airN, contaminated: airBad, zMean: airN ? airZSum / airN : 0 } }
    /* ★ v64 假声专项双通道交叉汇总（只描述，不改任何判定数值） */
    let cross = { agree: 0, supported: 0, belt_only: 0, neither: 0 }
    notes.forEach(n => { const j = judge(n.feat, vt)
      if (j.belt && cross[j.belt.cross] !== undefined) cross[j.belt.cross]++ })
    V.beltCross = cross
    const beltTxt = belt.linked
      ? ('气息联动（假声专项强佐证）：' + (V.beltAlignText || '') + ' · 对齐 ' + belt.alignedCount +
         '/' + notes.length + ' 字 · ' + belt.zRef + ' · 双通道一致 ' + cross.agree +
         '／有支撑干预 ' + cross.supported + '／塌陷或来自支撑 ' + cross.belt_only +
         ' · 只升置信度，不进判定')
      : ('气息未联动：' + (belt.reason || '上传音频无共同脉冲') + '（假声专项强佐证不生效，其余判定不受影响）')
    const dimsText = '起音 硬起音' + dim.HARD + '/软起音' + dim.ASPIRATE +
      '/舒起音' + dim.BALANCED + '/不可判定' +
      (dim.ONSET_TRANSITION + dim.ONSET_CONSONANT_MASKED + dim.UNKNOWN) + ' · 声带 厚' + tk.THICK + '/薄' + tk.THIN +
      '/重叠' + tk.OVERLAP + ' · 喉位代理 偏高' + ly.HIGH +
      '/中性' + ly.NEUTRAL + '/偏低' + ly.LOW + '（仅倾向）' +
      ' · 气流代理 ' + airN + '/' + notes.length + '（B/C级,非气流量测量,仅调置信）' +
      (airBad ? '（' + airBad + ' 音起音污染已拒）' : '')
    V.rec = { result: result, why: why, scores: scores, devIssues: devIssues,
      correctedFrom: '', action: R.action, rankConflict: conflict,
      nps: an.nps, medDur: an.medDur, noteCount: notes.length }
    const durMs = fp.envelope ? fp.envelope.length * (cfg.ENV_MS || 20) : fp.nFrames * cfg.STEP_MS
    const bars = devIssues.map(x => ({
      left: (x.t0 / Math.max(durMs, 1) * 100),
      width: Math.max(1.2, (x.t1 - x.t0) / Math.max(durMs, 1) * 100),
      cursor: Math.round(x.t0 / (cfg.ENV_MS || 20))
    }))
    V.cursor = 0
    /* ★ v50 逐音判定表格（v61 按字，含符合的字，行可点跳转） */
    const tableRows = vpTableOf(notes, vt, cfg.ENV_MS || 20)
    const speedTxt = '约 ' + an.nps.toFixed(2) + ' 字/秒 · 检出 ' + notes.length +
      ' 个字 · 中位字长 ' + (an.medDur / 1000).toFixed(2) + 's'
    this.setData({
      vpRecText: R.recText,
      vpRecWhy: why, vpConflict: conflict, vpRecIdx: weak ? -1 : best.idx,
      vpDevIssues: devIssues.slice(0, 8), vpAction: V.rec.action,
      vpSpeedText: speedTxt, vpDimsText: dimsText,
      vpSyllText: syllTxt, vpDriftText: driftTxt, vpBeltText: beltTxt, vpTypeBaseText: typeBaseTxt,
      vpRejectText: rejectN ? ('⚠ ' + rejectN + '/' + notes.length + ' 个字触发拒绝态（重叠区/起音边界/未定标等，已按倾向处理）') : '',
      vpCalText: (VOICE_CTX.calibrated ? '个人基线：已定标' : '个人基线：未定标（用本句句内锚点，置信度低）') +
        ' · 气流代理 B/C级（非气流量测量，仅调置信不硬判）',
      vpSpecOn: true, vpCursor: 0, vpEvidenceText: evTxt,
      vpCursorMax: Math.max(0, (fp.envelope ? fp.envelope.length : fp.nFrames) - 1),
      vpCursorText: '0.00s', vpDebug: true, vpDevBars: bars,
      vpTableRows: tableRows,
      vpSpecHint: '按字双窗口（起音层∥稳态层）· 约 ' + an.nps.toFixed(1) + ' 字/秒 · ' + notes.length +
        ' 个字 · 碰声波条跳到那一瞬的频谱 · 对数低频密化(插值去台阶)',
      /* ★ 分析完弹窗自动关闭，结论全部在主页面 */
      vpModal: false, vpAcousticText: this._vpAcousticText(fp),
      vpHint: '分析完成：弹窗已自动关闭，速度与判定结果在主页面'
    }, () => { const g = this._vp.gen; if (!this._vpAlive(g)) return
      this._initVpSpecCanvas(); this._vpUpdateNow(0) })
  },

  /* 一键按识别结果纠正标注 → 用已缓存的谱矩阵重出 Excel（不重算） */
  onVpCorrect() {
    const V = this._vp, gen = V.gen
    /* ★ v62 B1：旧写 V.recIdx，该字段从未赋值 → undefined<0 恒 false，
       弃权(vpRecIdx=-1)时若点到纠正会把 vpTypeIdx 写成 -1，
       _vpExportLocal 读 VOICE_TYPES[-1].rule.onset 直接抛 TypeError。 */
    const toIdx = this.data.vpRecIdx
    if (!this._vpAlive(gen) || toIdx < 0 || !V.rec || !VOICE_TYPES[toIdx]) return
    const from = this.data.vpTypes[this.data.vpTypeIdx] || ''
    /* ★ v57 快照：回调在下一轮渲染才跑，那时重置可能已清空 V */
    const fp = V.fp, cfg = V.cfg
    this.setData({ vpTypeIdx: toIdx }, () => {
      if (!this._vpAlive(gen)) return       /* 重置已发生 → 一个字节都不写回 */
      V.rec.correctedFrom = from
      V.rec.action = '按识别结果纠正标注：' + from + ' → ' + this.data.vpTypes[toIdx]
      /* ★ v42 偏离清单改按「音」重算 */
      const vt = VOICE_TYPES[this.data.vpTypeIdx]
      const list = devIssuesOfNotes((V.analysis || {}).notes || [], vt)
      V.rec.devIssues = list
      /* ★ v50 标注改了 → 表格按新标注唱法重算（只读缓存 notes，不重算谱） */
      const rows2 = vpTableOf((V.analysis || {}).notes || [], vt, V.cfg.ENV_MS || 20)
      const an2 = V.analysis || {}
      const drift2 = ((an2.syll || {}).drift || [])
      const driftTxt2 = drift2.length
        ? ('⚠ 本句内检测到 ' + drift2.length + ' 处字内倾向漂移（字边界≠唱法边界）')
        : '本句未检出字内倾向漂移（按字分析成立）'
      this.setData({ vpTableRows: rows2, vpDriftText: driftTxt2 })
      const durMs = V.fp.envelope ? V.fp.envelope.length * (V.cfg.ENV_MS || 20)
        : V.fp.nFrames * V.cfg.STEP_MS
      const bars = list.map(x => ({ left: (x.t0 / Math.max(durMs, 1) * 100),
        width: Math.max(1.2, (x.t1 - x.t0) / Math.max(durMs, 1) * 100),
        cursor: Math.round(x.t0 / (V.cfg.ENV_MS || 20)) }))
      this.setData({ vpConflict: false, vpAction: V.rec.action,
        vpRecText: '✅ 已纠正标注为「' + this.data.vpTypes[this.data.vpTypeIdx] + '」',
        vpDevIssues: list.slice(0, 8), vpDevBars: bars,
        vpHint: '标注已纠正，正在重写本地 Excel…' },
        () => { if (this._vpAlive(gen)) this._vpRedraw() })
      this._vpExportLocal(fp, cfg)
    })
  },

  /* 人工保持原标注：识别错了 / 这句唱得不标准，老师说了算 */
  onVpKeep() {
    const V = this._vp, gen = V.gen
    if (!this._vpAlive(gen) || !V.rec) return
    V.rec.correctedFrom = ''
    V.rec.action = '人工保持原标注（识别结果与标注不一致，以标注为准）'
    this.setData({ vpConflict: false, vpAction: V.rec.action,
      vpRecText: '✅ 已保持标注「' + (this.data.vpTypes[this.data.vpTypeIdx] || '') + '」',
      vpHint: '已记录人工判定，正在重写本地 Excel…' },
      () => { if (this._vpAlive(gen)) this._vpRedraw() })
    this._vpExportLocal(V.fp, V.cfg)
  },

  /* ★ v57 代次守卫：v50 的 V.gen 只作废「分析链路」的在途回调，
     v37 纠错链路后来新增的 setData 回调没接进来。重置后这些回调仍会执行，
     读已清空的 V.rec/V.fp/V.cfg 时抛 TypeError，打断渲染队列 → 界面不重置。
     统一判据：代次一致 + fp/cfg 仍在（重置后必然为 null）。 */
  _vpAlive(gen) {
    const V = this._vp
    return gen === V.gen && !!V.fp && !!V.cfg
  },

  onVpOpenExcel() {
    if (!this._vp.localPath) { wx.showToast({ title: '先生成 Excel', icon: 'none' }); return }
    wx.openDocument({ filePath: this._vp.localPath, fileType: 'xlsx', showMenu: true,
      fail: e => wx.showToast({ title: '打开失败：' + (e.errMsg || ''), icon: 'none' }) })
  },
  onVpReset() {
    this._pitchStop()   /* ★ v78 重置清掉音高轨迹与状态，避免串到下一句 */
    const V = this._vp
    V.gen = (V.gen || 0) + 1        /* ★ v50 作废所有在途异步回调，杜绝「重置后版面又回来」 */
    this._vpStopRec()
    this._vpStopPlay(true)
    V.localPath = ''; V.chunks = []; V.busy = false; V.fp = null; V.cfg = null; V.rec = null
    V.rawPcm = null; V.rawSr = 0    /* ★ v59 原始 PCM 随重置一起清，不占内存 */
    /* ★ v77 重置也回收上一句的原生规格素材 wav，避免本地堆积与「音频删了界面没重置」重演 */
    if (V.wav24Path) { try { wx.getFileSystemManager().unlink({ filePath: V.wav24Path, fail: () => {} }) } catch (e) {} }
    V.wav24Path = ''; V.srcBits = 0; V.specGuessed = false
    V.stage = 'idle'; V.playReady = false; V.playDiag = []; V.cursor = 0
    V.analysis = null; V.dim = null; V.evidence = null
    /* ★ v64 联动字段随重置一起清，不留到下一句 */
    V.beltLagMs = null; V.beltLagUse = null; V.beltT0 = 0; V.beltCalOk = false
    V.beltLink = null; V.beltCross = null; V.beltAlignText = ''
    V.rankCache = null      /* ★ v68 实时滑条缓存随重置清掉，不留给下一句 */
    /* ★ v72 播放自愈字段与云端选用明细随重置一起归零 */
    V.pendingSeekAt = 0; V.playStartMs = 0; V.playStartSec = 0
    V.followLocal = false; V.followFlat = 0; V.followLastT = -1
    V.cloudNote = ''; V.cloudDocs = V.cloudDocs || []
    /* ★ v65 基准采集模式随重置退出；已存的四类基准属受试者属性，跨句保留不清 */
    V.baseMode = null; V.baseCaptureKey = null
    /* ★ v75 重置也要退出采样态，否则下方正式录区一直隐藏 */
    this.setData({ vpBaseCapturing: false, vpBaseCaptureLabel: '' })
    /* ★ v61 字边界提示随重置一起清（合进下面同一次 setData，不另起异步） */
    V.specCtx = null; V.waveCtx = null
    V.specW = 0; V.specH = 0; V.waveW = 0; V.waveH = 0; V.waveLeft = 0
    this.setData({ vpStage: 'idle', vpBusy: false, vpHint: '', vpInfo: '', vpAcousticText: '', vpLocalSize: '',
      vpRecText: '', vpRecWhy: '', vpConflict: false, vpRecIdx: -1, vpDevIssues: [], vpAction: '',
      vpNeedAuth: false, vpSpecOn: false, vpDevBars: [], vpDebug: true,
      vpPlaying: false, vpNowText: '', vpSpeedText: '', vpPlayDiag: '',
      vpDimsText: '', vpRejectText: '', vpCalText: '', vpSpecHint: '', vpEvidenceText: '', vpNoiseText: '',
      vpBeltText: '', vpBaseModeIdx: -1, vpBaseModeText: '', vpTypeBaseText: '',
      vpBaseStatusText: this._vpBaseStatusText(),
      vpBaseModeText: '', vpBaseCapturing: false, vpBaseCaptureLabel: '',
      vpSyllText: '', vpDriftText: '',
      vpSpecInfoText: '', vpSpecDevText: '',
      vpTableRows: [], vpCursor: 0, vpCursorMax: 0, vpCursorText: '0.00s',
      vpCloudMismatch: '',
      /* ★ v50 最关键一行：弹窗内点「重置」也要关遮罩，否则整页被锁死 */
      vpModal: false })
    /* ★ v73 重置后按已存基准刷新按钮颜色（已采仍绿、未采回白） */
    this._vpBaseChips()
  },

})
