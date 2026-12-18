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
    frameCount: 0, frameHz: '0.0', expectHz: 160, recSec: '0',
    lagHint: '', mtuHint: '', perfHint: '',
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
    stepHint: '第 1 步：点「连接腰带」（当前显示 kg）'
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

  PAD_L: 16, PAD_R: 16,

  onLoad() {
    this._baseline = readBaseline()
    const bf = Number(wx.getStorageSync(BFIX_KEY) || 0)
    if (isFinite(bf) && bf > 0) { this._bFix = bf; this._b = bf }
    const sg = Number(wx.getStorageSync(SIGN_KEY) || 1)
    this._signFix = sg < 0 ? -1 : 1
  },
  onReady() { this.measureView(); this.registerBLEListener() },
  onUnload() { this.disconnect() },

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
    this._frames = []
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
    this._frames = []; this._analysis = null
    this._segId = 0; this._segStartT = 0; this._segLog = []
    this._segStartPending = false; this._tOrigin = 0
    this._peak = -Infinity; this._sum = 0; this._count = 0
    this.setData({
      phase: this.data.connected ? 1 : 0,
      modeIdx: -1, modeKey: '', modeLabel: '未选择', modeDesc: '',
      judgeOn: false, absOk: false, absHint: '', absForce: '--',
      segId: 0, segLog: [], segLogText: '',
      baseline: '--', tareText: '--', ampRef: '未校准', calCycles: 0,
      recording: false, calibrating: false, frameCount: 0, recSec: '0',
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
    const frames = this._frames
    const plotW = Math.max(1, W - padL - padR)
    const cols = Math.max(1, Math.floor(plotW))
    /* 绘制上限两道取小：① 屏幕像素列×2；② 精准采样率上限 × 视窗秒数。
       ② 保证任何档位下屏幕折线密度不超过 RATE_CAP_HZ 点/秒，
       与入库/判定/CSV 的 160 点/秒口径一致，不会画出一堆采不到的细节。 */
    // +1 容纳右端闭区间那一点（160Hz 真实密度下 N 秒窗是 N×160+1 点），短档仍严格逐点
    const capPts = Math.max(1, Math.round((this.data.spanSec || 10) * DRAW_RATE_CAP) + 1)
    const budget = Math.min(cols * 2, capPts)
    const winPts = i1 - i0 + 1
    const xOf = (p) => padL + ((p.t - t0) / 1000) * PX
    const yOf = (f) => padT + plotH - ((f - this._yLo) / (this._yHi - this._yLo)) * plotH
    const valOf = (p) => RAW_DISPLAY ? (p.dR !== undefined ? p.dR : p.R) : p.kg
    if (winPts <= budget) {
      const pts = []
      for (let i = i0; i <= i1; i++) {
        const p = frames[i]
        pts.push({ x: xOf(p), y: yOf(valOf(p)), m: p.mark || '' })
      }
      return { pts, winPts, drawn: pts.length, cols, envelope: false }
    }
    const rank = { '': 0, pass: 1, warn: 2, bad: 3 }
    /* 桶宽自适应：预算足时仍是 1px 列；受 160 点/秒上限约束时按等宽桶聚合，
       每桶保留 min/max 两点 → 可见极值一个不丢，绘制点 ≤ budget。 */
    const nCol = Math.max(1, Math.min(cols, Math.ceil(budget / 2)))
    const bucketPx = plotW / nCol
    const buckets = {}
    for (let i = i0; i <= i1; i++) {
      const p = frames[i], x = xOf(p)
      if (x < padL || x > W - padR) continue
      const c = Math.min(nCol - 1, Math.floor((x - padL) / bucketPx))
      const y = yOf(valOf(p)), m = p.mark || ''
      const b = buckets[c]
      if (!b) buckets[c] = { x: padL + (c + 0.5) * bucketPx, hi: y, lo: y, m }
      else {
        b.hi = Math.min(b.hi, y); b.lo = Math.max(b.lo, y)
        if (rank[m] > rank[b.m]) b.m = m
      }
    }
    const keys = Object.keys(buckets).map(Number).sort((a, b) => a - b)
    const pts = []
    keys.forEach((k) => {
      const b = buckets[k]
      pts.push({ x: b.x, y: b.hi, m: b.m })
      if (b.lo - b.hi > 0.5) pts.push({ x: b.x, y: b.lo, m: b.m })
    })
    return { pts, winPts, drawn: pts.length, cols, nCol, budget, envelope: true }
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

    if (!this._frames.length) return

    /* 二分定位窗内区间 → 生成可见点序列（短档逐点 / 超预算按列包络）。
       窗内点数 = spanSec × EFF_HZ；已录帧数不影响这里的开销。 */
    const frames = this._frames
    const i0 = lowerBoundByT(frames, t0)
    // +1e-6 让右端闭区间：自动跟随时 t1 恰为最新点，不能被排除
    const i1 = Math.max(i0 - 1, lowerBoundByT(frames, t1 + 1e-6) - 1)
    if (i1 < i0) { this._plotInfo = null; return }
    const pp = this.plotPoints(i0, i1, t0, PX, W, padL, padR, padT, plotH)
    this._plotInfo = pp
    const P = pp.pts
    if (!P.length) return

    // 按连续同色区间切 run；每个 run 内逐点落笔，跨 run 用前一个点续接避免断线
    const runs = []
    let rs = 0, rm = P[0].m
    for (let i = 1; i <= P.length; i++) {
      const m = i < P.length ? P[i].m : '__end__'
      if (m !== rm) { runs.push({ s: rs, e: i - 1, m: rm }); rs = i; rm = m }
    }
    runs.forEach((r) => {
      const color = MARK_COLOR[r.m] || MARK_COLOR['']
      const prev = r.s > 0 ? P[r.s - 1] : null
      const first = P[r.s], last = P[r.e]
      ctx.strokeStyle = color
      ctx.lineWidth = (r.m === 'bad' || r.m === 'warn') ? 2.8 : 2
      ctx.beginPath()
      if (prev) ctx.moveTo(prev.x, prev.y)
      else ctx.moveTo(first.x, first.y)
      for (let i = r.s; i <= r.e; i++) ctx.lineTo(P[i].x, P[i].y)
      ctx.stroke()
      // 同色段淡填充，异常段一眼成片
      ctx.lineTo(last.x, padT + plotH)
      ctx.lineTo(prev ? prev.x : first.x, padT + plotH)
      ctx.closePath()
      ctx.fillStyle = MARK_FILL[r.m] || MARK_FILL['']
      ctx.fill()
      // 异常段起点小圆点 + 竖线
      if (r.m === 'bad' || r.m === 'warn') {
        const x = first.x
        if (x >= padL && x <= W - padR) {
          ctx.fillStyle = color
          ctx.beginPath(); ctx.arc(x, padT + 5, 3.5, 0, Math.PI * 2); ctx.fill()
          ctx.strokeStyle = color; ctx.lineWidth = 1
          ctx.beginPath(); ctx.moveTo(x, padT + 9); ctx.lineTo(x, padT + plotH); ctx.stroke()
        }
      }
    })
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
      /* 绘制有硬预算：上次超过 DRAW_BUDGET_MS 就跳过下一 tick 的 drawChart，
         把逻辑层/视图层让给 BLE 回调。状态栏与预警照常跑，不受影响。 */
      if (this._drawSkip > 0) this._drawSkip--
      else {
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

    if (this.data.recording || this.data.calibrating) {
      // 段起点待定：只在该段第一帧到达时补一次（显式布尔，不靠 t===0 猜）
      if (this.data.recording && this._segId && this._segStartPending) {
        this._segStartT = t
        this._segStartPending = false
        const log = this._segLog.find(s => s.id === this._segId)
        if (log) log.t0 = t
      }
      // 每一帧都固化「当时」的标签，而不是导出时统一取当前值。
      // 这样采样中途切模式 / 改 subject / 改 trial 都不会把前面的帧写串。
      // 无帧数上限：每一帧都入库，录多久由老师自己决定
      this._frames.push({
        t, w: wall, R, kg, dR: R - base,
        mode: this.data.modeKey || '',
        purpose: this.data.purpose || '',
        subject: this.data.subject || 'S1',
        trial: this.data.trial || 1,
        targetHz: this.data.freqHz || 0,
        segId: this._segId || 0,
        segStartT: this._segStartT || 0,
        segT: (this._segStartT ? (t - this._segStartT) / 1000 : 0)
      })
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
      this.setData({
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
        perfHint: this.data.perfHint
      }, () => this.diagUiDone())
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
  diagPush(arr, v) { arr.push(v); if (arr.length > DIAG_N) arr.shift() },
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
        this._bigSeen = false; this._mtuHint = ''; this._lostBatches = 0
        this._hzVal = 0; this._hzCount = 0; this._connecting = false
        this.setData({
          connected: false, phase: 0, recording: false, calibrating: false,
          currentForce: '0', frameHz: '0.0', lagHint: '', mtuHint: '', perfHint: '', absForce: '--', absOk: false,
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
    this._R0 = null; this._shortBuf = []; this._shortHead = 0; this._frames = []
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
    this._b = 0; this._R0 = null; this._TARE0 = null; this._shortBuf = []; this._shortHead = 0; this._frames = []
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
    if (this.data.recording) { wx.showToast({ title: '先结束当前记录', icon: 'none' }); return }
    this._frames = []; this._peak = -Infinity; this._sum = 0; this._count = 0
    this._tOrigin = 0
    this.setData({ calibrating: true, stepHint: '可选：做 3 次自然静息呼吸，做完点「完成校准」（也可跳过）' })
    this.startChartLoop()
  },

  /* ---------- 开始 / 停止记录 ---------- */
  /* R0 在「就绪」时已冻结，这里不再重设，连做多关基线一致 */
  startTrial(m, judge, hz) {
    this._frames = []; this._lastLongHint = 0; this._confirmUntil = 0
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
      recording: true, frameCount: 0, peak: '0', average: '0', recSec: '0',
      canvasW: Math.max(this._viewW, 320), scrollLeft: 0,
      followHint: '自动跟随最新 · 视窗 ' + (this.data.spanSec || DEFAULT_SPAN) + 's',
      verdict: '', verdictTitle: '', verdictDetail: '',
      judged: false, segList: [], segSummary: '', previewHint: '',
      baselineInfo: '', stepHint: tip,
      segId: 1, segLog: this._segLog.slice(), segLogText: this.segLogText()
    }, () => {
      this.resizeAndDraw(); this.syncYAxis(); this.startChartLoop()
    })
  },
  toggleRecord() {
    if (!this.data.recording) {
      wx.showToast({ title: '先点上方任一模式开始', icon: 'none', duration: 2500 }); return
    }
    this.stopChartLoop()
    this.setData({
      recording: false,
      stepHint: '记录已停止 · 点「结束并出结果」或「导出 CSV」'
    })
    wx.showToast({ title: '记录已停止（R0 保留）', icon: 'success' })
  },

  finishTrial() {
    if (!this._frames.length) { wx.showToast({ title: '没有记录数据', icon: 'none' }); return }
    if (this.data.recording) { this.stopChartLoop(); this.setData({ recording: false }) }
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
          ? '采样完成（' + this._segLog.length + ' 段）· 直接点「导出 CSV」，一份表已按段标好模式，不用手动拆'
          : '歌唱状态已完成 · 只记录曲线，未判定')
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
      stepHint: '判定完成 · 曲线已按段染色，点下方条目可跳到那一段；再点任一模式即可录下一遍'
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
    this._frames = []
    this._peak = -Infinity; this._sum = 0; this._count = 0
    this._autoFollow = true; this._analysis = null; this._winT0 = 0
    this._confirmUntil = 0
    this._segId = 0; this._segStartT = 0; this._segLog = []
    this._segStartPending = false; this._tOrigin = 0
    this.setData({
      recording: false, calibrating: false, frameCount: 0, recSec: '0',
      freqHz: 0, freqLabel: '', freqModal: false,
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
    this._bigSeen = false; this._mtuHint = ''; this._lostBatches = 0
    this._nearby = []; this._hzVal = 0; this._hzCount = 0
    this._pendingFreq = null
    this.setData({
      connected: false, phase: 0, recording: false, calibrating: false, deviceId: '',
      freqModal: false, freqHz: 0, freqLabel: '',
      currentForce: '0', frameHz: '0.0', lagHint: '', mtuHint: '', perfHint: '', absForce: '--', baseline: '--', tareText: '--',
      absOk: false, absHint: '', nearby: [], scanMsg: '',
      modeIdx: -1, modeKey: '', modeLabel: '未选择', judgeOn: false,
      segId: 0, segLog: [], segLogText: '',
      stepHint: '第 1 步：点「连接腰带」（当前显示 kg）'
    })
  }
})
