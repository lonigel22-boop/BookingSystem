/**
 * v71 个人基准云端库云函数：ksstTypeBase
 *
 * 部署：微信开发者工具 → cloudfunctions/ksstTypeBase → 右键「上传并部署：云端安装依赖」
 * 集合：ksst_typebase（权限建议「仅创建者可读写」；本函数内亦按 _openid 显式隔离）
 *
 * 载荷定版：每类只允许 anchors / meanLog / words / at / durMs 五个键。
 * 判定内核不依赖云端；云端只负责多份存档的列表、取回、保存、删除。
 *
 * 四个 action：
 *   list  → 精简元数据列表（字段投影，不拉 67KB types），按 at 倒序，最多 100 条；
 *            旧存档按需补取一次 types 小投影，显示结果不变
 *   get   → 按 _id 取回一份完整文档（含 types，约 67KB）
 *   save  → 服务端二次白名单后写入一份
 *   del   → 按 _id 删除一份（只能删自己的）
 */
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const COLL = 'ksst_typebase'
const FIELDS = ['anchors', 'meanLog', 'words', 'at', 'durMs']
const TYPES = ['modal', 'falsetto', 'strongMix', 'lightMix']
const MIN_WORDS = 2

/* 服务端二次白名单：客户端即使混入 rows / pcm / xlsx 也一律挡掉 */
function cleanTypes(src) {
  const out = {}
  const s = (src && typeof src === 'object') ? src : {}
  for (let ti = 0; ti < TYPES.length; ti++) {
    const k = TYPES[ti], t = s[k]
    if (!t || typeof t !== 'object') continue
    const o = {}
    for (let fi = 0; fi < FIELDS.length; fi++) {
      const f = FIELDS[fi]
      if (t[f] != null) o[f] = t[f]
    }
    if (o.anchors && typeof o.anchors === 'object') {
      const a = {}, keys = Object.keys(o.anchors)
      for (let ki = 0; ki < keys.length; ki++) {
        const f = keys[ki], arr = o.anchors[f]
        if (Array.isArray(arr)) {
          const clean = []
          for (let i = 0; i < arr.length; i++) {
            const x = arr[i]
            if (typeof x === 'number' && isFinite(x)) clean.push(x)
          }
          a[f] = clean
        }
      }
      o.anchors = a
    }
    out[k] = o
  }
  return out
}
/* ★ v86 优先读 save 时落的顶层 typeN/bandN（list 投影字段）；
   旧存档没有这两个字段时仍从 types 计算，显示结果与 v85 完全一致。 */
function metaOf(d, extra) {
  const tp = d.types || {}
  let n = d.typeN, bands = d.bandN
  if (n === undefined || bands === undefined) {
    n = 0
    for (let i = 0; i < TYPES.length; i++) if (tp[TYPES[i]] && tp[TYPES[i]].words >= MIN_WORDS) n++
    bands = ((tp[TYPES[0]] || {}).meanLog || []).length
  }
  if (extra) { n = extra.n; bands = extra.bands }
  return {
    _id: d._id, name: d.name || '未命名', at: d.at || '',
    version: d.version || '', subject: d.subject || '',
    sizeBytes: d.sizeBytes || 0, feature_def: d.feature_def || '',
    payload: d.payload || '', n: n, bands: bands
  }
}
/* 只投影列表真正用到的字段，避免把 67KB × 100 的 types 全量拉进云函数内存 */
const LIST_FIELD = { name: true, at: true, version: true, subject: true,
  sizeBytes: true, feature_def: true, payload: true, typeN: true, bandN: true }
async function legacyMeta(coll, id) {
  const r = await coll.doc(id).field({ types: true }).get().catch(() => null)
  const d = r && r.data
  if (!d || !d.types) return { n: 0, bands: 0 }
  let n = 0
  for (let i = 0; i < TYPES.length; i++) if (d.types[TYPES[i]] && d.types[TYPES[i]].words >= MIN_WORDS) n++
  return { n: n, bands: ((d.types[TYPES[0]] || {}).meanLog || []).length }
}
const fail = (msg) => ({ ok: false, err: String(msg || '') })

exports.main = async (event) => {
  const wxCtx = cloud.getWXContext()
  const openid = wxCtx.OPENID || ''
  const action = (event && event.action) || 'list'
  const coll = db.collection(COLL)
  try {
    if (action === 'list') {
      /* 云函数端 get 上限 100 条（小程序端直连只有 20 条） */
      const r = await coll.where({ _openid: openid })
        .field(LIST_FIELD).orderBy('at', 'desc').limit(100).get()
      const rows = r.data || []
      /* ★ v86 旧存档（无 typeN/bandN）单独补取一次 types 小投影，
         通常只有 0~几条；新存档零额外请求。 */
      const patches = await Promise.all(rows.map(d =>
        (d.typeN === undefined || d.bandN === undefined) ? legacyMeta(coll, d._id) : null))
      const data = []
      for (let i = 0; i < rows.length; i++) data.push(metaOf(rows[i], patches[i]))
      return { ok: true, data: data }
    }
    if (action === 'get') {
      const id = event._id
      if (!id) return fail('缺少 _id')
      const r = await coll.doc(id).get().catch(() => null)
      const d = r && r.data
      if (!d) return fail('基准不存在')
      if (d._openid && d._openid !== openid) return fail('无权访问该基准')
      return { ok: true, doc: d }
    }
    if (action === 'save') {
      const types = cleanTypes(event.types)
      if (!Object.keys(types).length) return fail('基准内容为空')
      const sizeBytes = JSON.stringify(types).length
      const doc = {
        _openid: openid,
        name: String((event.name || '基准')).slice(0, 40),
        at: new Date().toISOString(),
        version: String(event.version || '').slice(0, 120),
        subject: String(event.subject || '').slice(0, 60),
        feature_def: String(event.feature_def || '').slice(0, 500),
        payload: FIELDS.join(','),
        /* ★ v86 顶层冗余字段，供 list 投影直接读，避免拉回整份 types */
        typeN: TYPES.filter(k => types[k] && types[k].words >= MIN_WORDS).length,
        bandN: ((types[TYPES[0]] || {}).meanLog || []).length,
        types: types,
        sizeBytes: sizeBytes
      }
      const r = await coll.add({ data: doc })
      return { ok: true, _id: r._id, sizeBytes: sizeBytes, name: doc.name }
    }
    if (action === 'del') {
      const id = event._id
      if (!id) return fail('缺少 _id')
      /* 先校验 _openid，避免越权删除他人文档 */
      const r = await coll.doc(id).get().catch(() => null)
      const d = r && r.data
      if (!d) return fail('基准不存在')
      if (d._openid && d._openid !== openid) return fail('无权删除该基准')
      await coll.doc(id).remove()
      return { ok: true }
    }
    return fail('未知 action: ' + action)
  } catch (e) {
    return fail((e && (e.errMsg || e.message)) || '云端操作失败')
  }
}
