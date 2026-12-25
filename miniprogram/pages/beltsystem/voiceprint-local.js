/* v36 声音指纹采集 · 纯本地工具模块（与腰带同一个页面）  [v77: 按素材原生 sr/位深]
   只做：wav 解析（16/24/32bit） / 按原生采样率逐帧谱矩阵 / 本地 3-sheet xlsx。
   ★ 不重采样、不改位深：cfg.SR / cfg.F_MAX / cfg.BITS 由调用方从素材规格填入。
   ★ 不自带 FFT：谱函数由 index.js 注入（复用 v34 唱法判定的 spectrumAt / logSpectrum），
     所以采集数据与唱法判定天然同一口径，Zero 重复计算，全程不联网、不碰判定内核。 */

/* ---------- 解码 / 重采样 ---------- */
function resampleTo(pcm, fromSr, toSr) {
  if (Math.abs(fromSr - toSr) < 1) return pcm
  const n = Math.floor(pcm.length * toSr / fromSr), out = new Float32Array(n)
  const r = fromSr / toSr
  for (let i = 0; i < n; i++) {
    const x = i * r, a = Math.floor(x), f = x - a
    out[i] = (pcm[a] || 0) * (1 - f) + (pcm[a + 1] || 0) * f
  }
  return out
}

/* ★ v76 wav 解析：支持 16/24/32bit 整数 PCM 与 32bit IEEE float，单/双声道、任意采样率。
   目标口径 48kHz / 24bit：24bit 样本解到 Float32 是数值无损表示（不改变源文件、不重采样），
   位深与采样率作为元数据回填 Excel。找 fmt / data chunk，兼容非 44 字节头与奇数长度块。 */
function parseWav(buf) {
  const dv = new DataView(buf)
  if (dv.byteLength < 44) throw new Error('文件太短，不是有效 wav')
  const tag = o => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('不是 wav（RIFF/WAVE）')
  let off = 12, fmt = null, data = null
  while (off + 8 <= dv.byteLength) {
    const id = tag(off), sz = dv.getUint32(off + 4, true)
    if (id === 'fmt ') fmt = { format: dv.getUint16(off + 8, true), ch: dv.getUint16(off + 10, true),
      sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) }
    if (id === 'data') { data = { off: off + 8, len: sz }; break }
    off += 8 + sz + (sz % 2)
  }
  if (!fmt || !data) throw new Error('wav 缺 fmt / data 块')
  const isFloat = fmt.format === 3 && fmt.bits === 32
  if (!(fmt.format === 1 && (fmt.bits === 16 || fmt.bits === 24 || fmt.bits === 32)) && !isFloat)
    throw new Error('只支持 16/24/32bit PCM wav 或 32bit float wav（当前 format=' + fmt.format + ' bits=' + fmt.bits + '）')
  const bytes = fmt.bits / 8
  const n = Math.min(Math.floor(data.len / bytes), Math.floor((dv.byteLength - data.off) / bytes))
  const frames = Math.floor(n / fmt.ch), pcm = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let v = 0
    for (let c = 0; c < fmt.ch; c++) {
      const o = data.off + (i * fmt.ch + c) * bytes
      let s = 0
      if (fmt.bits === 16) s = dv.getInt16(o, true) / 32768
      else if (fmt.bits === 24) {
        /* 用加法而非 <<16：JS 位运算会把 0xFF<<16 变成负数，符号扩展会翻车 */
        let x = dv.getUint8(o) + dv.getUint8(o + 1) * 256 + dv.getUint8(o + 2) * 65536
        if (x >= 0x800000) x -= 0x1000000
        s = x / 8388608
      } else s = isFloat ? dv.getFloat32(o, true) : dv.getInt32(o, true) / 2147483648
      v += s
    }
    pcm[i] = v / fmt.ch
  }
  return { pcm: pcm, sr: fmt.sr, ch: fmt.ch, bits: fmt.bits, format: fmt.format }
}

/* ★ v52 一阶高通（60Hz）：切风声/手持轰鸣，80Hz 以下才动，
   而我们频谱 X 轴从 80Hz 起、所有频带都在 80Hz 以上，判据频段不受影响。
   一阶 IIR：y[n] = a*(y[n-1] + x[n] - x[n-1])，a = RC/(RC+dt)。
   默认关，保证与已采数据口径一致；开启时 Excel 元数据写明。 */
function highPass60(pcm, sr, fc) {
  const f = fc || 60, dt = 1 / (sr || 48000), rc = 1 / (2 * Math.PI * f)
  const a = rc / (rc + dt), out = new Float32Array(pcm.length)
  let y = 0, xp = 0
  for (let i = 0; i < pcm.length; i++) { const x = pcm[i]; y = a * (y + x - xp); out[i] = y; xp = x }
  return out
}


/* ★ v60 砖墙 40Hz 零相位高通（替代 v52 一阶 60Hz IIR）。
   整段补零到 2^k → Float64 radix-2 FFT → 置零 <fc 的 bin 与其共轭 → 共轭法逆 FFT。
   为什么砖墙优于 IIR：一阶 6dB/oct 在 80Hz 仍约 −2dB（会压 H1/低次谐波），
   且有相位失真与起始瞬态（实测 220Hz 纯音起始 50ms 偏差 0.379）；
   砖墙零相位、30Hz 完全归零、80Hz 以上一个 bit 不动、稳态误差 0.0001。
   边界：整段频域滤波属周期卷积，首尾有边缘瞬态；已加 150ms 淡入淡出压到噪底级
   （否则 0~200ms 静音段会留下 0.047 假包络被切成假音）。仍建议开头留 0.2s 静音。
   N 取刚好 >= 信号长度的 2^k；20s@48k → 2^20（960000→1048576），实测约 200ms（桌面 V8）。 */
function fftBig(re, im) {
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
      /* ★ v86 运算顺序与 v85 完全相同，逐位等价；各值只读一次 */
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
function brickWall40(pcm, sr, fc) {
  const f = fc || 40
  let N = 1
  while (N < pcm.length) N <<= 1
  const re = new Float64Array(N), im = new Float64Array(N)
  /* ★ v62 B3：NaN 会经 FFT 扩散到全部频域、逆变换后整段变 NaN，
     入口先净化非有限样本（正常信号逐字节不变）。 */
  for (let i = 0; i < pcm.length; i++) re[i] = isFinite(pcm[i]) ? pcm[i] : 0
  fftBig(re, im)
  const kMax = Math.ceil(f * N / sr)
  for (let k = 0; k < kMax; k++) { re[k] = 0; im[k] = 0; re[N - k] = 0; im[N - k] = 0 }
  for (let i = 0; i < N; i++) im[i] = -im[i]      /* 共轭 → 正变换 → 共轭/N 即逆变换 */
  fftBig(re, im)
  const out = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) out[i] = re[i] / N
  /* ★ v60 首尾各 150ms raised-cosine 淡入淡出：压掉周期卷积的边缘瞬态。
     实测含 30Hz 强低频时，不淡入会在 0~200ms 静音段留下 0.047 的假包络，
     analyzeNotes 会把它切成第 1 个假音。首尾本来就是录音留白，不影响真实唱段。 */
  const W = Math.min(Math.round(sr * 0.15), Math.floor(out.length / 2))
  for (let i = 0; i < W; i++) {
    const g = 0.5 - 0.5 * Math.cos(Math.PI * i / W)
    out[i] *= g; out[out.length - 1 - i] *= g
  }
  return out
}

/* ★ v52 噪底画像：只读静音段，不改一个样本。
   20ms 窗 RMS 的 10% 分位数作噪底，另给峰值/整句 SNR/静音占比。
   用途仅：Excel 元数据 + 主页面质量门提示 + 每音 SNR 降权（不改信号、不改谱矩阵列）。
   文献口径：SNR 掉到约 10dB 时噪声开始改 HNR，故 10dB 为提示线，需自行采标定。 */
function noiseProfileOf(sig, cfg) {
  const sr = cfg.SR, step = Math.max(1, Math.round(sr * (cfg.ENV_MS || 20) / 1000))
  const n = Math.max(1, Math.floor(sig.length / step)), v = new Float32Array(n)
  let peak = 1e-9
  for (let i = 0; i < n; i++) {
    let acc = 0; const a = i * step
    for (let k = a; k < a + step && k < sig.length; k++) {
      const smp = sig[k]; if (isFinite(smp)) acc += smp * smp   /* v62 B3：跳过 NaN 样本 */
    }
    v[i] = Math.sqrt(acc / step); if (v[i] > peak) peak = v[i]
  }
  /* ★ v86 Float32Array.sort 默认数值升序，与 JS 数组 + 比较闭包等价，
     但不再复制成 n 个装箱元素的 JS 数组。 */
  const sorted = v.slice().sort()
  const floor = Math.max(1e-9, sorted[Math.floor(sorted.length * 0.10)] || 1e-9)
  const silent = v.reduce((a, x) => a + (x <= floor * 1.6 ? 1 : 0), 0) / n
  return { floorRms: floor, peakRms: peak,
    floorDb: Number((20 * Math.log10(floor)).toFixed(2)),
    snrDb: Number((20 * Math.log10(peak / floor)).toFixed(2)),
    silentRatio: Number(silent.toFixed(3)),
    usable: silent >= 0.05 && peak / floor > 1.6 }
}

/* 对数频带的边界表（K 由 cfg.BINS 定，v55 起 1280）：写进 Excel 第三 sheet */
function bandTable(cfg) {
  /* ★ v56 与 index.js 的 logFreqAt 严格同一公式（γ 型优先，γ=0 退回 skew 幂律）。
     第三 sheet 的边界/中心必须与谱矩阵逐列对应。 */
  const lo = Math.log(cfg.F_MIN), hi = Math.log(cfg.F_MAX), out = []
  const skew = cfg.LOG_SKEW || 1, g = cfg.LOG_GAMMA || 0, K = cfg.BINS
  const A = Math.exp(-g * lo), B = Math.exp(-g * hi)
  const edge = k => {
    const u = k / K
    return g > 0 ? Math.exp(-Math.log(Math.max(1e-12, A - u * (A - B))) / g)
                 : Math.exp(lo + (hi - lo) * Math.pow(u, skew))
  }
  for (let k = 0; k < K; k++) {
    const a = edge(k)
    const b = edge(k + 1)
    out.push({ i: k + 1, lo: a, hi: b, center: Math.sqrt(a * b),
      label: 'b' + String(k + 1).padStart(3, '0') + '_' + Math.round(a) + 'Hz' })
  }
  return out
}


/* ══════════════════ ACOUSTIC_PROFILE_BEGIN (v87) ══════════════════
   参考：Praat / ADSV / CepstralVox 的 CPP(S) 与 HNR；openSMILE GeMAPS 的
   Alpha Ratio、Hammarberg Index、谱斜率、H1−H2、H1−A3；VoceVista 的
   实时声谱+泛音参考线+音高/颤音视图；Sundberg 的歌手共振峰与 SPR；
   Sundberg/Nix 的颤音 rate/extent；Sundberg、Omori、Kovačić 的 LTAS；
   中国音乐学院学报「民族与美声唱法声学本质」的 COG / 偏度 / 峰度。
   ★ 全部是【旁路佐证与可解释依据】，不写进 judge()、不改判定式、
     不改 Excel 三个 sheet 的结构与频谱矩阵的列。 */
const AP_CFG = {
  pitchFloor: 60, pitchCeil: 333.3,      /* CPP quefrency 搜索（Praat 默认 F0 范围） */
  sprLo: [0, 2000], sprHi: [2000, 4000],/* SPR：2–4k 峰 − 0–2k 峰（Omori 1996） */
  sfBand: [2500, 3500],                  /* 歌手共振峰区（Sundberg 1974） */
  gearLo: [50, 1000], gearHi: [1000, 5000], /* Alpha Ratio（GeMAPS） */
  hammLo: [0, 2000], hammHi: [2000, 5000], /* Hammarberg Index（GeMAPS） */
  h1a3: [2500, 3500],                   /* H1−A3 带代理（v44 同口径） */
  rolloff: 0.85,                         /* 85% 能量滚降 */
  vibRate: [4.5, 6.5], vibExtent: [50, 120], /* 颤音正常带（cents 峰峰） */
  tiltChest: 12, tiltFalsetto: 18        /* 声区谱倾斜分界 dB/oct（文献量级） */
}
/* 倒谱工作区（Float64，fftBig 原地变换），一次分配全程复用 */
const AP_RE = new Float64Array(2048), AP_IM = new Float64Array(2048)
const AP_D = new Float64Array(256), AP_CM = new Float64Array(256)

/* 标准 CPP 口径：倒谱 = FFT(log power spectrum)，在 quefrency
   [sr/333.3, sr/60] 找峰，减去该区间最小二乘回归线（Praat/Hillenbrand）。
   ⚠ 量级与 Praat PowerCepstrogram 的 CPPS 不同（缺时间/quefr 平滑与预加重），
   只作【周期性代理】用于方向与质量门提示，不套用临床阈值。 */
function apCpp(pw, sr, N) {
  const h = pw.length
  if (N !== AP_RE.length) return 0
  AP_RE.fill(0); AP_IM.fill(0)
  for (let i = 0; i < h; i++) {
    const v = 10 * Math.log10(pw[i] + 1e-20)
    AP_RE[i] = v
    if (i > 0 && i < h) AP_RE[N - i] = v
  }
  fftBig(AP_RE, AP_IM)
  const q0 = Math.max(2, Math.round(sr / AP_CFG.pitchCeil))
  const q1 = Math.min((N >> 1) - 1, Math.round(sr / AP_CFG.pitchFloor))
  if (q1 <= q0) return 0
  let pk = -1, pv = -Infinity, sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0
  for (let q = q0; q <= q1; q++) {
    const a = Math.sqrt(AP_RE[q] * AP_RE[q] + AP_IM[q] * AP_IM[q])
    if (a > pv) { pv = a; pk = q }
    sx += q; sy += a; sxx += q * q; sxy += q * a; n++
  }
  if (pk < 0 || !isFinite(pv)) return 0
  const den = n * sxx - sx * sx
  const a = den > 1e-9 ? (n * sxy - sx * sy) / den : 0
  const b = (sy - a * sx) / n
  return Math.max(0, pv - (a * pk + b))
}

/* 帧级声学量。db/pw 为线性 FFT 谱，log 为对数频带（dB），prev 为上一帧 db。
   全部只做 O(N) 扫描，不新增 FFT 之外的变换。 */
function apFrame(sp, log, sr, N, prev) {
  const db = sp.db, h = db.length, binHz = sr / N
  /* ★ 兼容：注入的 spectrumAt 若只给 db（旧契约），由 dB 反推线性功率。
     产品 spectrumAt 直接给 pw，走零分配分支。 */
  let pw = sp.pw
  if (!pw || pw.length !== h) {
    pw = new Float32Array(h)
    for (let i = 0; i < h; i++) pw[i] = Math.pow(10, db[i] / 10)
  }
  const at = f => Math.max(1, Math.min(h - 1, Math.round(f / binHz)))
  const maxDb = (a, b) => { let m = -1e9; for (let i = at(a); i <= at(b) && i < h; i++) if (db[i] > m) m = db[i]; return m }
  const sumPw = (a, b) => { let s = 0; for (let i = at(a); i <= at(b) && i < h; i++) s += pw[i]; return s }
  const f0 = (sp.feat && sp.feat.f0) || 0
  /* 谐波倾斜代理：H1..H8 的 dB 对 log2(谐波序号) 做最小二乘，取 −斜率 (dB/oct)。
     受共振峰污染，只作方向量；文献 chest ≤12、falsetto ≥18、mix 12~18。 */
  let sk = 0, sy = 0, sxx = 0, sxy = 0, n = 0
  if (f0 > 60) for (let k = 1; k <= 8; k++) {
    const f = k * f0; if (f > sr / 2) break
    const x = Math.log(k) / Math.LN2, y = maxDb(Math.max(80, f - binHz), f + binHz)
    sk += x; sy += y; sxx += x * x; sxy += x * y; n++
  }
  const den = n * sxx - sk * sk
  const tiltOct = n >= 4 && den > 1e-9 ? -(n * sxy - sk * sy) / den : 0
  /* 线性功率谱统计：归一化质心、85% 滚降、平坦度、熵 */
  let tot = 0, wsum = 0, gm = 0, ent = 0, cnt = 0
  for (let i = 1; i < h; i++) { const p = pw[i]; tot += p; wsum += i * binHz * p; gm += Math.log(p + 1e-20); cnt++ }
  const centroid = tot > 0 ? wsum / tot : 0
  let acc = 0, rolloff = 0
  for (let i = 1; i < h; i++) { acc += pw[i]; if (acc >= tot * AP_CFG.rolloff) { rolloff = i * binHz; break } }
  const flatness = cnt && tot > 0 ? Math.exp(gm / cnt) / (tot / cnt) : 0
  for (let i = 1; i < h; i++) { const p = tot > 0 ? pw[i] / tot : 0; if (p > 1e-12) ent -= p * Math.log(p) }
  const entropy = cnt > 1 ? ent / Math.log(cnt) : 0
  /* 谱通量（librosa 口径：相邻帧正差分均值，时间动态/起音线索） */
  let flux = 0
  if (prev && prev.length === h) { let c = 0; for (let i = 1; i < h; i++) { const d = db[i] - prev[i]; if (d > 0) flux += d; c++ } flux /= (c || 1) }
  /* 对数频带分布的偏度 / 峰度（民族 vs 美声的音色形态：Sk>0 低频主导、bk>3 峰锐） */
  let m = 0, m2 = 0, m3 = 0, m4 = 0, K = 0
  for (let k = 0; k < log.length; k++) { m += log[k]; K++ }
  m /= (K || 1)
  for (let k = 0; k < log.length; k++) { const d = log[k] - m; m2 += d * d; m3 += d * d * d; m4 += d * d * d * d }
  m2 /= (K || 1); m3 /= (K || 1); m4 /= (K || 1)
  const sd = Math.sqrt(m2)
  const skew = sd > 1e-9 ? m3 / (sd * sd * sd) : 0
  const kurt = sd > 1e-9 ? m4 / (m2 * m2) : 0
  const hiPeak = maxDb(AP_CFG.sprHi[0], AP_CFG.sprHi[1])
  const loPeak = maxDb(AP_CFG.sprLo[0], AP_CFG.sprLo[1])
  const q = {
    cpp: apCpp(pw, sr, N),
    spr: hiPeak - loPeak,                                   /* Singing Power Ratio */
    hamm: loPeak - maxDb(AP_CFG.hammHi[0], AP_CFG.hammHi[1]),
    alpha: 10 * Math.log10((sumPw(AP_CFG.gearLo[0], AP_CFG.gearLo[1]) + 1e-12) /
                           (sumPw(AP_CFG.gearHi[0], AP_CFG.gearHi[1]) + 1e-12)),
    h1a3: maxDb(80, 300) - maxDb(AP_CFG.h1a3[0], AP_CFG.h1a3[1]),
    h12: (sp.feat && sp.feat.h12) || 0,
    tiltOct: tiltOct,
    centroidN: f0 > 0 ? centroid / f0 : 0,                 /* SC/F0 归一化 */
    rolloff: rolloff, flatness: flatness, entropy: entropy, flux: flux,
    skew: skew, kurt: kurt,
    /* 0–500 / 500–1500 线性回归斜率（GeMAPS Spectral Slope 简化代理） */
    slopeLow: (db[at(500)] - db[at(100)]) / (400 / 1000),
    slopeMid: (db[at(1500)] - db[at(500)]) / (1000 / 1000)
  }
  for (const k in q) if (!isFinite(q[k])) q[k] = 0
  return q
}

/* 独立 YIN（自带 scratch，绝不碰实时音高链路的 PITCH_SCRATCH） */
function apYin(fr, sr) {
  const W = fr.length, half = W >> 1, TM = Math.min(AP_D.length - 1, half - 1), d = AP_D, cm = AP_CM
  let e = 0; for (let i = 0; i < W; i++) e += fr[i] * fr[i]
  const rms = Math.sqrt(e / W)
  if (!isFinite(rms) || rms < 0.004) return null
  for (let t = 1; t <= TM; t++) { let s = 0; for (let i = 0; i < half; i++) { const v = fr[i] - fr[i + t]; s += v * v } d[t] = s }
  cm[0] = 1; let run = 0, dmin = 1
  for (let t = 1; t <= TM; t++) { run += d[t]; cm[t] = run > 1e-12 ? d[t] * t / run : 1; if (t >= 3 && cm[t] < dmin) dmin = cm[t] }
  const thr = Math.min(0.6, 0.12 + 0.88 * dmin)
  let best = -1
  for (let t = 3; t < TM; t++) if (cm[t] < thr) { best = t; break }
  if (best < 0 || 1 - dmin < 0.55) return null
  while (best + 1 < TM && cm[best + 1] < cm[best]) best++
  const a = best > 0 ? cm[best - 1] : cm[best], b = cm[best], c = best + 1 <= TM ? cm[best + 1] : cm[best]
  const dd = 2 * (2 * b - a - c), sh = Math.abs(dd) > 1e-12 ? (c - a) / dd : 0
  const f0 = sr / (best + Math.max(-0.5, Math.min(0.5, sh)))
  return isFinite(f0) && f0 > 60 && f0 < 1200 ? { f0: f0, clarity: 1 - dmin } : null
}
/* 16k 降采样 + 50ms hop 的 F0 轨迹，供颤音分析（5~7Hz 需 >14Hz 采样） */
function apF0Track(sig, sr) {
  const T = 16000, W = 512, hop = 800
  const n = Math.min(1 << 21, Math.floor(sig.length * T / sr))
  if (n < W + hop) return { f0: [], hopMs: hop * 1000 / T }
  const ds = new Float32Array(n), r = sr / T
  for (let i = 0; i < n; i++) { const x = i * r, a = Math.floor(x), f = x - a; ds[i] = (sig[a] || 0) * (1 - f) + (sig[a + 1] || 0) * f }
  const out = []
  for (let p = 0; p + W <= n; p += hop) { const y = apYin(ds.subarray(p, p + W), T); out.push(y ? y.f0 : 0) }
  return { f0: out, hopMs: hop * 1000 / T }
}
/* 颤音：取最长连续有声段 → 半音化 → 去线性趋势 → 零穿率 + 峰峰 extent */
function apVibrato(tr) {
  const s = tr.f0, hopMs = tr.hopMs, out = { rate: 0, extent: 0, regular: 0, present: false, n: 0 }
  if (s.length < 12) return out
  let bs = -1, bl = 0, cs = -1
  for (let i = 0; i <= s.length; i++) {
    if (i < s.length && s[i] > 0) { if (cs < 0) cs = i }
    else if (cs >= 0) { if (i - cs > bl) { bl = i - cs; bs = cs } cs = -1 }
  }
  if (bs < 0 || bl < 12) return out
  const a = []
  for (let i = bs; i < bs + bl; i++) a.push(69 + 12 * Math.log(s[i] / 440) / Math.LN2)
  const m = a.length, xm = (m - 1) / 2
  let sx = 0, sy = 0, sxx = 0, sxy = 0
  for (let i = 0; i < m; i++) { sx += i; sy += a[i]; sxx += i * i; sxy += i * a[i] }
  const den = m * sxx - sx * sx, k = den > 1e-9 ? (m * sxy - sx * sy) / den : 0, b = (sy - k * sx) / m
  const d = []
  for (let i = 0; i < m; i++) d.push(a[i] - (k * i + b))
  let cross = 0
  for (let i = 1; i < m; i++) if ((d[i - 1] < 0 && d[i] >= 0) || (d[i - 1] >= 0 && d[i] < 0)) cross++
  const durS = m * hopMs / 1000
  const sorted = d.slice().sort((x, y) => x - y)
  const lo = sorted[Math.floor(m * 0.1)], hi = sorted[Math.min(m - 1, Math.floor(m * 0.9))]
  out.rate = durS > 0 ? cross / 2 / durS : 0
  out.extent = (hi - lo) * 100
  /* 规则性：相邻半周期长度的一致性（1 − 归一化标准差） */
  const z = []
  for (let i = 1; i < m; i++) if ((d[i - 1] < 0 && d[i] >= 0) || (d[i - 1] >= 0 && d[i] < 0)) z.push(i)
  if (z.length >= 4) {
    const g = []; for (let i = 1; i < z.length; i++) g.push(z[i] - z[i - 1])
    const gm = g.reduce((x, y) => x + y, 0) / g.length
    const sd = Math.sqrt(g.reduce((x, y) => x + (y - gm) * (y - gm), 0) / g.length)
    out.regular = gm > 0 ? Math.max(0, 1 - sd / gm) : 0
  }
  out.n = m
  out.present = out.rate >= AP_CFG.vibRate[0] && out.rate <= AP_CFG.vibRate[1] &&
                out.extent >= 20 && out.extent <= 150 && out.regular >= 0.5
  return out
}
/* 起音 10–90% RMS 上升时间（声门闭合/软起音的时间线索） */
function apAttackMs(env, envMs) {
  if (!env || !env.length) return 0
  let pk = 0; for (let i = 0; i < env.length; i++) if (env[i] > pk) pk = env[i]
  if (pk <= 0) return 0
  let a = -1, b = -1
  for (let i = 0; i < env.length; i++) { if (a < 0 && env[i] >= pk * 0.1) a = i; if (env[i] >= pk * 0.9) { b = i; break } }
  return a >= 0 && b > a ? (b - a) * envMs : 0
}
/* 句级汇总：有声帧取均值；LTAS 用各帧线性 db 均值的 2.5–3.5k 相对抬升 */
function apFinish(rows, sig, sr, cfg, envelope) {
  const keys = ['cpp','spr','hamm','alpha','h1a3','h12','tiltOct','centroidN',
    'rolloff','flatness','entropy','flux','skew','kurt','slopeLow','slopeMid']
  const p = { n: rows.length, voiced: 0, ltasSf: 0, vibrato: apVibrato(apF0Track(sig, sr)),
    attackMs: apAttackMs(envelope, cfg.ENV_MS || 20) }
  keys.forEach(k => p[k] = 0)
  if (!rows.length) return p
  const vals = {}; keys.forEach(k => vals[k] = [])
  rows.forEach(r => { if (!r.voiced) return; p.voiced++; keys.forEach(k => vals[k].push(r.q[k])) })
  keys.forEach(k => {
    const a = vals[k]
    if (a.length) p[k] = a.reduce((x, y) => x + y, 0) / a.length
  })
  /* LTAS：所有帧的 db 算术平均后，2.5–3.5k 与 1–2k 的差（Sundberg/Omori 方向量） */
  if (rows[0].db) {
    const h = rows[0].db.length, binHz = sr / cfg.FFT_N, lt = new Float64Array(h)
    rows.forEach(r => { for (let i = 0; i < h; i++) lt[i] += r.db[i] })
    for (let i = 0; i < h; i++) lt[i] /= rows.length
    const mx = (a, b) => { let m = -1e9; for (let i = Math.round(a / binHz); i <= Math.round(b / binHz) && i < h; i++) if (lt[i] > m) m = lt[i]; return m }
    p.ltasSf = mx(2500, 3500) - mx(1000, 2000)
  }
  return p
}
/* 11 类唱法（用户命名规范）的声学方向核对：只给依据，不给分类结论。
   方向取自声区 H1−H2/谱倾斜、歌手共振峰、鼻化 CPP、民族/美声 COG 等文献量级。 */
const AP_STYLE = {
  '真声':   { h12: 'low', tiltOct: 'shallow', cpp: 'high' },
  '假声':   { h12: 'high', tiltOct: 'steep', cpp: 'low' },
  '强混':   { h12: 'mid', tiltOct: 'mid', cpp: 'high' },
  '弱混':   { h12: 'mid', tiltOct: 'mid', cpp: 'low' },
  '平衡混': { tiltOct: 'mid', cpp: 'mid' },
  '咽音':   { spr: 'high', ltasSf: 'high' },
  '歌剧':   { spr: 'high', ltasSf: 'high', cpp: 'high' },
  '鼻音':   { cpp: 'low', entropy: 'high' },
  '民歌':   { centroidN: 'high', skew: 'neg' },
  '呜咽':   { h12: 'high', tiltOct: 'steep', cpp: 'low' },
  '喊唱':   { h12: 'low', tiltOct: 'shallow', cpp: 'high' }
}
const AP_STYLE_ALIAS = { modal:'真声', falsetto:'假声', strongMix:'强混', lightMix:'弱混',
  chest:'真声', head:'假声', belt:'喊唱', opera:'歌剧', twang:'咽音', nasal:'鼻音', cry:'呜咽' }
function apStyleKey(label) {
  const t = String(label || '')
  if (AP_STYLE[t]) return t
  for (const k in AP_STYLE) if (t.indexOf(k) >= 0) return k
  return AP_STYLE_ALIAS[t] || ''
}
function apStyleEvidence(p, label) {
  const k = apStyleKey(label), rule = AP_STYLE[k]
  const out = { style: k || '', agree: [], against: [] }
  if (!rule || !p || !p.voiced) return out
  const H = { h12:'H1−H2', tiltOct:'谱倾斜', cpp:'周期性(CPP代理)', spr:'SPR(2–4k突出)',
    ltasSf:'LTAS 3k峰', entropy:'谱熵', centroidN:'归一化质心', skew:'谱偏度' }
  const test = (key, dir) => {
    const v = p[key]
    if (key === 'tiltOct') return dir === 'shallow' ? v <= 12 : dir === 'steep' ? v >= 18 : v > 12 && v < 18
    if (key === 'h12') return dir === 'low' ? v <= 2 : dir === 'high' ? v >= 6 : v > 2 && v < 6
    if (key === 'cpp') return dir === 'high' ? v >= 12 : dir === 'low' ? v < 8 : v >= 8 && v < 12
    if (key === 'spr' || key === 'ltasSf') return dir === 'high' ? v >= -8 : v < -8
    if (key === 'entropy') return dir === 'high' ? v >= 0.7 : v < 0.7
    if (key === 'centroidN') return dir === 'high' ? v >= 8 : v < 8
    if (key === 'skew') return dir === 'neg' ? v < 0 : v >= 0
    return true
  }
  for (const key in rule) {
    const ok = test(key, rule[key])
    ;(ok ? out.agree : out.against).push(H[key] || key)
  }
  return out
}
function apTextOf(p, ev) {
  if (!p || !p.n) return ''
  /* ★ 防御：个别字段在异常/裁剪路径可能缺失，展示层绝不能抛错打断分析 */
  const v = (x) => isFinite(x) ? Number(x) : 0
  const d1 = (x) => v(x).toFixed(1), d2 = (x) => v(x).toFixed(2)
  const vb = p.vibrato || { rate: 0, extent: 0, present: false }
  const L = []
  L.push('声学画像 v87（旁路佐证，不进判定）')
  L.push('CPP代理 ' + d1(p.cpp) + ' · SPR ' + d1(p.spr) + 'dB · 倾斜 ' + d1(p.tiltOct) + 'dB/oct')
  L.push('H1−H2 ' + d1(p.h12) + 'dB · 质心/F0 ' + d1(p.centroidN) + ' · 滚降85% ' + d1(v(p.rolloff) / 1000) + 'k')
  L.push('LTAS 3k峰 ' + d1(p.ltasSf) + 'dB · 通量 ' + d2(p.flux) + ' · 起音 ' + v(p.attackMs).toFixed(0) + 'ms')
  L.push('颤音 ' + d1(vb.rate) + 'Hz / ' + v(vb.extent).toFixed(0) + '¢' +
    (vb.present ? '（在 4.5–6.5Hz 正常带）' : '（未构成稳定颤音）'))
  if (ev.style) L.push('与【' + ev.style + '】方向：' +
    (ev.agree.length ? '✓ ' + ev.agree.join(' / ') : '—') +
    (ev.against.length ? '  ·  ✗ ' + ev.against.join(' / ') : ''))
  return L.join('\n')
}
/* ACOUSTIC_PROFILE_END (v87) */

/* ★ 核心：PCM → 每 STEP_MS 一帧谱的紧凑矩阵。
   opts = { spectrumAt, logSpectrum, cfg }；谱函数来自 index.js（v34 口径），
   每帧编成一条字符串：time|rms|f0|h12|tilt|harm|b1,...,bK（dB ×10 取整，K=cfg.BINS）。 */
function buildFingerprint(pcm, sr, opts) {
  const cfg = opts.cfg
  const sig = resampleTo(pcm, sr, cfg.SR)
  const durMs = Math.min(cfg.MAX_MS, Math.floor(sig.length / cfg.SR * 1000))
  const nF = Math.max(1, Math.floor(durMs / cfg.STEP_MS))
  const rows = []
  const apRows = []          /* ★ v87 旁路帧级指标（不写进 rows / xlsx 列） */
  let apPrev = null
  for (let i = 0; i < nF; i++) {
    const tMs = i * cfg.STEP_MS
    /* ★ v77 cfg.SR 就是素材原生采样率（resampleTo 为 no-op），
       F_MAX = 该素材 Nyquist，逐文件传给 logSpectrum 生成自己的频带轴。 */
    const sp = opts.spectrumAt(sig, Math.round(tMs / 1000 * cfg.SR), cfg.SR)
    const log = opts.logSpectrum(sp.db, cfg.SR, cfg.FFT_N, cfg.F_MAX)
    /* ★ v87 复用同一帧的 db/pw/log，零额外 FFT（倒谱 CPP 另需一次 2048 复数 FFT） */
    if (cfg.FFT_N === AP_RE.length)
      apRows.push({ q: apFrame(sp, log, cfg.SR, cfg.FFT_N, apPrev), db: sp.db, rms: sp.rms })
    apPrev = sp.db
    /* ★ v62 B3：解码异常/畸形输入会产生 NaN，旧版把 'NaN' 字符串写进谱矩阵行，
       再被 _vpExportLocal 的 Number() 变成 NaN 单元格 → xlsx 可损坏。
       统一把非有限值落到 DB_FLOOR / 0，保证每行都是可解析数字。 */
    const q = []
    const floorQ = Math.round((cfg.DB_FLOOR !== undefined ? cfg.DB_FLOOR : -100) * 10)
    for (let k = 0; k < log.length; k++) {
      const v = log[k] * 10
      q.push(isFinite(v) ? Math.round(v) : floorQ)
    }
    const num = (v, d) => { const x = Number(v); return isFinite(x) ? x.toFixed(d) : (0).toFixed(d) }
    rows.push([
      num(tMs / 1000, 3), num(sp.rms, 6), num(sp.feat.f0, 1),
      num(sp.feat.h12, 1), num(sp.feat.tilt, 1), num(sp.feat.harm, 4)
    ].join('|') + '|' + q.join(','))
  }
  /* ★ v42 细包络：ENV_MS 一窗（默认 20ms，比 0.1s 谱帧密 5 倍），
     直接对重采样后的 PCM 求 RMS，供声波时间轴用，不受谱帧步长限制。 */
  const envMs = cfg.ENV_MS || 20
  const envStep = Math.max(1, Math.round(cfg.SR * envMs / 1000))
  const nE = Math.max(1, Math.floor(durMs / envMs))
  const envelope = new Float32Array(nE)
  for (let i = 0; i < nE; i++) {
    let acc = 0; const a = i * envStep
    for (let k = a; k < a + envStep && k < sig.length; k++) {
      const smp = sig[k]; if (isFinite(smp)) acc += smp * smp  /* v62 B3 */
    }
    envelope[i] = Math.sqrt(acc / envStep)
  }
  /* ★ v87 有声帧阈值与 _vpFrames 同口径（rmsMax×0.032），保证佐证与判定看同一批帧 */
  let rmsMax = 1e-9
  apRows.forEach(r => { if (r.rms > rmsMax) rmsMax = r.rms })
  apRows.forEach(r => { r.voiced = r.rms > rmsMax * 0.032 })
  const profile = apFinish(apRows, sig, cfg.SR, cfg, envelope)
  return { rows: rows, durMs: durMs, nFrames: nF, bins: cfg.BINS, sampleRate: cfg.SR,
    envelope: envelope, envStepMs: envMs, noise: noiseProfileOf(sig, cfg), profile: profile }
}

/* ---------- 本地 xlsx 生成器：store ZIP + OOXML，零依赖零网络 ---------- */
/* 本地 xlsx 生成器：store 模式 ZIP + OOXML 三个工作表。
   零依赖、零网络、零云端 —— 直接在手机文件系统写出 .xlsx。
   支持任意列数（列名 A~ZZZ）与中文 sheet 名。 */

const T = (() => { const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0 }
  return t })()
function crc32(b) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < b.length; i++) c = T[(c ^ b[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}
/* UTF-8 编码（含中文 sheet 名 / 受试者名） */
/* ★ v86 两遍预分配：v85 先把每个 UTF-8 字节 push 进 JS 数组 a，
   9MB xlsx → 约 900 万元素（V8 里 ~72MB 堆 + 数组扩容搬移），再 Uint8Array.from(a)。
   改为第一遍只数长度、第二遍直接写 Uint8Array，输出逐字节一致，峰值内存降一个量级。 */
function utf8(s) {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c < 0xD800 || c > 0xDBFF) n += 3
    else { i++; n += 4 }
  }
  const out = new Uint8Array(n)
  let p = 0
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i)
    if (c < 0x80) out[p++] = c
    else if (c < 0x800) { out[p++] = 0xC0 | c >> 6; out[p++] = 0x80 | c & 63 }
    else if (c < 0xD800 || c > 0xDBFF) {
      out[p++] = 0xE0 | c >> 12
      out[p++] = 0x80 | (c >> 6) & 63
      out[p++] = 0x80 | c & 63
    } else {
      i++; c = 0x10000 + ((c - 0xD800) << 10) + (s.charCodeAt(i) - 0xDC00)
      out[p++] = 0xF0 | c >> 18
      out[p++] = 0x80 | (c >> 12) & 63
      out[p++] = 0x80 | (c >> 6) & 63
      out[p++] = 0x80 | c & 63
    }
  }
  return out
}
function u16(a, v) { a.push(v & 255, (v >> 8) & 255) }
function u32(a, v) { a.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255) }

/* store 模式 ZIP（不压缩，纯 JS 拼装；无需 JSZip / pako） */
/* ★ v86 两遍写：v85 先为每个文件造 lf/cd/ent 三个 Uint8Array（合计 ≈ xlsx 体积），
   再 new Uint8Array(total) 全部 set 一份 → 峰值内存是成品的两倍还多。
   现在第一遍只算 CRC / 文件名 / 长度与偏移，第二遍直接写进唯一成品缓冲，逐字节一致。 */
function buildZip(files) {
  const meta = []
  let off = 0, cdSize = 0
  files.forEach(f => {
    const n = utf8(f.name)
    const m = { f: f, crc: crc32(f.data), n: n, off: off,
      len: 30 + n.length + f.data.length }
    meta.push(m)
    off += m.len
    cdSize += 46 + n.length
  })
  const total = off + cdSize + 22
  const out = new Uint8Array(total)
  let p = 0
  meta.forEach(m => {
    const h = []
    u32(h, 0x04034b50); u16(h, 20); u16(h, 0); u16(h, 0); u16(h, 0); u16(h, 0)
    u32(h, m.crc); u32(h, m.f.data.length); u32(h, m.f.data.length); u16(h, m.n.length); u16(h, 0)
    out.set(Uint8Array.from(h), p); p += 30
    out.set(m.n, p); p += m.n.length
    out.set(m.f.data, p); p += m.f.data.length
  })
  meta.forEach(m => {
    const cd = []
    u32(cd, 0x02014b50); u16(cd, 20); u16(cd, 20); u16(cd, 0); u16(cd, 0); u16(cd, 0); u16(cd, 0)
    u32(cd, m.crc); u32(cd, m.f.data.length); u32(cd, m.f.data.length); u16(cd, m.n.length)
    u16(cd, 0); u16(cd, 0); u16(cd, 0); u16(cd, 0); u32(cd, 0); u32(cd, m.off)
    out.set(Uint8Array.from(cd), p); p += 46
    out.set(m.n, p); p += m.n.length
  })
  const e = []
  u32(e, 0x06054b50); u16(e, 0); u16(e, 0); u16(e, files.length); u16(e, files.length)
  u32(e, cdSize); u32(e, off); u16(e, 0)
  out.set(Uint8Array.from(e), p)
  return out
}
/* ★ v86 fast path：绝大多数单元格不含需转义字符，避免每格 4 次全局正则替换。
   含特殊字符时仍走原来同一串 replace，输出逐字符一致。 */
function esc(s) {
  const t = String(s)
  if (!(/[&<>"]/.test(t))) return t
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
function colName(i) { // 0->A  25->Z  26->AA  261->IV
  let s = ''
  i += 1
  while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26) }
  return s
}
function sheetXml(rows) {
  let maxC = 0
  rows.forEach(r => { if (r.length > maxC) maxC = r.length })
  /* ★ v86 列名一次算好：v85 每单元格调一次 colName（循环 + fromCharCode + 拼接），
     101×3078 ≈ 31 万次。查表后输出完全一致。 */
  const names = new Array(maxC)
  for (let c = 0; c < maxC; c++) names[c] = colName(c)
  const dim = '<dimension ref="A1:' + colName(Math.max(0, maxC - 1)) + Math.max(1, rows.length) + '"/>'
  const L = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">', dim, '<sheetData>']
  rows.forEach((r, ri) => {
    L.push('<row r="' + (ri + 1) + '">')
    r.forEach((v, ci) => {
      const ref = names[ci] + (ri + 1)
      if (typeof v === 'number' && isFinite(v)) L.push('<c r="' + ref + '"><v>' + v + '</v></c>')
      else L.push('<c r="' + ref + '" t="inlineStr"><is><t>' + esc(v == null ? '' : v) + '</t></is></c>')
    })
    L.push('</row>')
  })
  L.push('</sheetData></worksheet>')
  return utf8(L.join(''))
}

/* sheets: [{name, rows}] → ArrayBuffer（可直接喂 fs.writeFile / wx.openDocument） */
function buildXlsx(sheets) {
  const names = sheets.map((s, i) => 'sheet' + (i + 1) + '.xml')
  const ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    names.map(n => '<Override PartName="/xl/worksheets/' + n + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>'
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
  const wb = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets.map((s, i) => '<sheet name="' + esc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>'
  const wbr = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    names.map((n, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/' + n + '"/>').join('') + '</Relationships>'
  const files = [
    { name: '[Content_Types].xml', data: utf8(ct) },
    { name: '_rels/.rels', data: utf8(rels) },
    { name: 'xl/workbook.xml', data: utf8(wb) },
    { name: 'xl/_rels/workbook.xml.rels', data: utf8(wbr) }
  ]
  sheets.forEach((s, i) => files.push({ name: 'xl/worksheets/' + names[i], data: sheetXml(s.rows) }))
  const b = buildZip(files)
  return b.buffer
}


/* ★ v43 把 Float32 PCM 包成 16bit 单声道 wav（44 字节头），供本地播放器回听。
   与 parseWav 互为逆操作，采样率保持原始 sr，不重采样。 */
function pcmToWav(pcm, sr) {
  const n = pcm.length
  const buf = new ArrayBuffer(44 + n * 2)
  const dv = new DataView(buf)
  const wr = (p, st) => { for (let i = 0; i < st.length; i++) dv.setUint8(p + i, st.charCodeAt(i)) }
  wr(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); wr(8, 'WAVE'); wr(12, 'fmt ')
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true)
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true)
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true)
  wr(36, 'data'); dv.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) {
    let v = Math.round(pcm[i] * 32767)
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768
    dv.setInt16(44 + i * 2, v, true)
  }
  return buf
}

/* ★ v77 按【素材原生位深】把 Float32 PCM 包成单声道 wav（44 字节头 + 偶数对齐 pad）。
   bits 支持 16 / 24 / 32（32 用整数 PCM，不用 float，规避播放器兼容问题）：
     - 微信录音帧固定 16bit → 落盘 16bit/48k，不擅自扩位深（扩位深不改变信息、但会误导规格）
     - 上传 24bit wav → 落盘 24bit 同规格；上传 32bit → 落盘 32bit 同规格
   与 parseWav 的对应分支互为逆操作。回听播放器仍单独用 pcmToWav（16bit），
   这份素材 wav 只作保存/转发，不挂到 audio.src。
   ⚠ 采样率 sr 同样由调用方从素材原生规格传入，本函数不做任何重采样。 */
function pcmToWavAs(pcm, sr, bits) {
  const b = (bits === 24 || bits === 32) ? bits : 16
  const bytes = b / 8, n = pcm.length, dataLen = n * bytes, pad = dataLen % 2
  const buf = new ArrayBuffer(44 + dataLen + pad)
  const dv = new DataView(buf)
  const wr = (p, st) => { for (let i = 0; i < st.length; i++) dv.setUint8(p + i, st.charCodeAt(i)) }
  wr(0, 'RIFF'); dv.setUint32(4, 36 + dataLen + pad, true); wr(8, 'WAVE'); wr(12, 'fmt ')
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true)
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * bytes, true)  /* byteRate = sr × 1 × bytes */
  dv.setUint16(32, bytes, true); dv.setUint16(34, b, true)        /* blockAlign, bits */
  wr(36, 'data'); dv.setUint32(40, dataLen, true)
  const scale = b === 16 ? 32767 : (b === 24 ? 8388607 : 2147483647)
  const lo = -(scale + 1), hi = scale
  for (let i = 0; i < n; i++) {
    let v = Math.round(pcm[i] * scale)
    if (v > hi) v = hi; else if (v < lo) v = lo
    const o = 44 + i * bytes
    if (b === 16) dv.setInt16(o, v, true)
    else if (b === 24) {
      dv.setUint8(o, v & 255); dv.setUint8(o + 1, (v >> 8) & 255); dv.setUint8(o + 2, (v >> 16) & 255)
    } else dv.setInt32(o, v, true)
  }
  if (pad) dv.setUint8(44 + dataLen, 0)
  return buf
}
/* v76 兼容别名：旧调用 pcmToWav24(pcm, sr) 仍等价 */
function pcmToWav24(pcm, sr) { return pcmToWavAs(pcm, sr, 24) }

module.exports = { resampleTo, parseWav, bandTable, buildFingerprint, buildXlsx, colName,
  crc32, pcmToWav, pcmToWav24, pcmToWavAs, highPass60, brickWall40, fftBig, noiseProfileOf,
  apCpp, apFrame, apYin, apF0Track, apVibrato, apAttackMs, apFinish, apStyleEvidence,
  apStyleKey, apTextOf, AP_CFG, AP_STYLE }
