// 网桥 FetchBridge：通过 @system.interconnect 与手机端 AstroBox「网桥 FetchBridge」插件通信。
// 部分设备不支持快应用原生 fetch（如小米手环 10 Pro），开启「启用网桥」后网络请求经此通道转发。
// 协议：FetchBridge v4（PROTOCOL.md），本端声明 v3 能力（分片 + ACK 滑动窗口流控，不启用 v4 流）。
// 回调形态与 @system.fetch 对齐：success({code, data, headers}) / fail(msg, code) / complete()
import {showToast} from "@system.prompt"
import * as settings from "./settings.js"

let interconnectModule = null
try {
  interconnectModule = require("@system.interconnect")
} catch (e) {
  interconnectModule = null
}

const HS_TIMEOUT = 5000 // 握手超时：3 次往返（count 0→1→2）未完成视为插件未响应
const REQUEST_TIMEOUT = 60000 // 单个请求超时
const HS_COOL_MS = 10000 // 握手失败冷却：期间不再主动握手，请求直接回退原生 fetch
// 手环主动断开后的静默窗口：期间忽略手机端发来的握手，
// 避免「刚关掉开关、手机握手回包又到了」把桥重新激活、开关自己弹回去
const MANUAL_OFF_MS = 30000
const KA_INTERVAL = 300000 // 保活间隔：FetchBridge 插件侧 600s 空闲过期，每 5 分钟握手重置计时

// 本端能力声明：v3（分片 + ACK 流控）。
// 只声明 base64 编码与 none 压缩——插件按本端声明顺序选择，解码路径单一不易出错；
// 不声明 stream/version 4：本应用无流式需求，插件对 v3 端严格走 v3 行为。
const LOCAL_CAPS = {
  version: 3,
  chunk: true,
  maxChunkSize: 4096,
  encodings: ["base64"],
  compressions: ["none"],
  ack: true,
  ackWindow: 4
}

const STATE_KEY = "__velaai_bridge__"

// 跨页 JS 模块实例相互隔离：连接/握手状态/请求表/消息分发必须挂 global 单一实例，
// 否则各页各自 attach conn.onmessage 会互相覆盖（后挂载者截断前者的消息），请求也会互相串线
function state() {
  if (typeof global !== "undefined" && global && global[STATE_KEY]) return global[STATE_KEY]
  const s = {
    conn: null,
    connInitDone: false,
    open: false,
    active: false, // 桥接是否已激活（握手完成）
    hsInitiated: false, // 当前握手是否由本端发起（设置页开关触发）
    hsPromise: null,
    hsResolve: null,
    hsTimer: null,
    hsCoolUntil: 0,
    manualOffUntil: 0, // 手环主动断开后的静默期截止时间（期间忽略手机端握手）
    pending: {}, // 全应用共享请求表：id 全局唯一
    seq: 0,
    kaTimer: null // 保活定时器：桥激活期间定期握手，防止插件侧会话空闲过期
  }
  if (typeof global !== "undefined" && global) global[STATE_KEY] = s
  return s
}

// 是否支持网桥（设备具备 @system.interconnect 能力）
export function bridgeSupported() {
  return !!interconnectModule
}

// 是否启用网桥。
// 以 global.APP_SETTING 为准：设置页 toggle 时 update() 会同步写该标记（跨页共享、即时生效），
// 避免本页模块实例缓存过期导致「已关闭仍走网桥」；仅当 global 从未初始化时才兜底读配置缓存
export function bridgeEnabled() {
  const g = typeof global !== "undefined" && global.APP_SETTING ? global.APP_SETTING.bridgeEnabled : undefined
  if (g !== undefined) return g === true
  const s = settings.getAll()
  return s && s.bridgeEnabled === true
}

// 桥接是否已激活（握手完成）
export function bridgeActive() {
  return state().active
}

// 建立互联通道并挂载全局 onmessage（不发起握手）：
// 应用启动时调用一次，插件可随时主动补发握手（网络就绪/会话过期保活），手环随时能被连上
export function ensureConn() {
  if (!bridgeSupported()) return null
  return getConn()
}

// 获取互联单例连接（onmessage 只挂一次，全局分发）
function getConn() {
  const st = state()
  if (st.conn) return st.conn
  if (st.connInitDone) return null
  st.connInitDone = true
  if (!interconnectModule) return null
  try {
    st.conn = interconnectModule.instance()
  } catch (e) {
    st.conn = null
    return null
  }
  if (st.conn) {
    st.conn.onopen = function () {
      st.open = true
      console.log("FB: 互联连接打开")
      // 通道（重）连后自动补握手恢复桥接：系统会自动重建互联通道（含蓝牙抖动后的重连），
      // 开关开启且桥未激活时立即握手，避免等到下次发消息才发现断桥
      if (bridgeEnabled() && !st.active && Date.now() >= st.hsCoolUntil && !st.hsPromise) {
        connect()
      }
    }
    st.conn.onmessage = dispatch
    st.conn.onclose = function () {
      st.open = false
      deactivateBridge("互联连接已断开", "网桥意外断开")
    }
    st.conn.onerror = function () {
      st.open = false
      deactivateBridge("互联连接异常", "网桥意外断开")
    }
  }
  return st.conn
}

// 发送消息到插件。Vela 官方文档：connect.send(OBJECT) 的 data 必须是 Object（宿主自动
// 序列化为 JSON 传输）；传字符串会导致手机端收到带引号的字符串帧、解析失败检测不到数据。
// 失败静默，由上层超时/握手失败兜底
function send(data) {
  const st = state()
  if (!st.conn) return false
  try {
    st.conn.send({
      data: data,
      fail: function (e) {
        console.log("FB: 发送失败 " + JSON.stringify(e))
      }
    })
    return true
  } catch (e) {
    return false
  }
}

// 消息分发：按 tag 路由（未知 tag 按协议要求忽略，仅记日志）。
// 路由体整体 try/catch：单条消息处理异常只记日志，不向宿主回调抛出、不影响后续消息
function dispatch(event) {
  try {
    const raw = event && event.data
    const parsed = typeof raw === "string" ? safeParse(raw) : raw
    if (!parsed || !parsed.tag) {
      console.log("FB: 收到无法解析的消息：" + (typeof raw === "string" ? raw.substr(0, 120) : typeof raw))
      return
    }
    const tag = parsed.tag
    if (tag === "__hs__") {
      handleHandshake(parsed)
    } else if (tag === "fetch") {
      handleFetchHeader(parsed)
    } else if (tag === "fetch-chunk") {
      handleFetchChunk(parsed)
    } else if (tag === "fetch-ack" || tag === "fetch-stream" || tag === "fetch-stream-ack" ||
               tag === "fetch-stream-cancel" || tag === "fetch-stream-error") {
      // fetch-ack 方向为快应用→插件；stream 系列仅在 v4 协商后出现（本端声明 v3 不会收到）
      console.log("FB: 忽略 tag=" + tag)
    } else {
      console.log("FB: 忽略未知 tag=" + tag)
    }
  } catch (e) {
    console.log("FB: 消息处理异常 " + (e && e.message ? e.message : e))
  }
}

// 握手：ping-pong 计数。收到 count<2 回送 count+1；count>=2 视为完成，不再回包
function handleHandshake(msg) {
  const st = state()
  const count = typeof msg.count === "number" ? msg.count : 0
  console.log("FB: 收到握手 count=" + count)
  // 手环刚主动断开：静默窗口内不回包、不激活，否则手机端残留的握手回包会把桥又连上
  if (!st.active && Date.now() < st.manualOffUntil) {
    console.log("FB: 手环已主动断开，忽略手机端握手")
    return
  }
  if (count < 2) {
    const next = count + 1
    sendHs(next)
    // 我方发出 count>=2 即完成我方侧握手（本端发起时收到 count1 走这里）
    if (next >= 2) finishHandshake()
  } else {
    // 对端确认完成（插件发起时收到 count2 走这里）
    finishHandshake()
  }
}

function sendHs(count) {
  console.log("FB: 发送握手 count=" + count)
  return send({ tag: "__hs__", count: count, caps: LOCAL_CAPS })
}

// 握手完成：激活桥接；若非本端发起（插件主动连上来）则自动启用开关并提示
function finishHandshake() {
  const st = state()
  const wasActive = st.active
  const initiated = st.hsInitiated
  st.hsInitiated = false
  activateBridge()
  if (!wasActive && !initiated) openBridgeSwitch()
}

// 保活：桥激活期间每 5 分钟发一次完整握手（协议规定握手重置插件侧空闲计时），
// 防止 10 分钟无请求后插件会话过期、请求石沉大海。发送失败说明通道已死，立即停桥
function startKeepalive() {
  const st = state()
  stopKeepalive()
  st.kaTimer = setInterval(function () {
    if (!st.active) return
    console.log("FB: 保活握手")
    if (!sendHs(0)) deactivateBridge("互联连接已断开", "网桥意外断开")
  }, KA_INTERVAL)
}

function stopKeepalive() {
  const st = state()
  if (st.kaTimer) {
    clearInterval(st.kaTimer)
    st.kaTimer = null
  }
}

// 激活桥接：置标记、结算等待中的握手、启动保活
function activateBridge() {
  const st = state()
  st.active = true
  console.log("FB: 网桥握手完成")
  startKeepalive()
  if (st.hsResolve) {
    clearTimeout(st.hsTimer)
    const r = st.hsResolve
    st.hsResolve = null
    st.hsTimer = null
    st.hsPromise = null
    r(true)
  }
}

// 停用桥接：置 inactive、结算握手等待、reject 所有在途请求
// toastMsg 仅在桥接原本处于激活状态时弹出（未连接时的通道抖动不提示）
function deactivateBridge(msg, toastMsg) {
  const st = state()
  const wasActive = st.active
  st.active = false
  st.hsInitiated = false
  stopKeepalive()
  if (st.hsResolve) {
    clearTimeout(st.hsTimer)
    const r = st.hsResolve
    st.hsResolve = null
    st.hsTimer = null
    st.hsPromise = null
    r(false)
  }
  const ids = Object.keys(st.pending)
  for (let i = 0; i < ids.length; i++) {
    const req = st.pending[ids[i]]
    if (req) {
      clearTimeout(req.timer)
      failReq(req, msg || "网桥连接断开", 0)
    }
  }
  if (wasActive && toastMsg) {
    showToast({ message: toastMsg })
  }
  console.log("FB: 网桥停用 - " + (msg || "未知原因"))
}

// 主动发起握手。
// manual=true：设置页开关触发，失败弹安装提示并自动关闭开关；
// manual=false（自动重连/请求触发）：失败只进冷却静默回退，绝不动开关——
// 通道抖动后的重试失败不代表插件没了，误关开关会让桥彻底停用
export function connect(timeout, manual) {
  const st = state()
  const c = getConn()
  if (!c) {
    console.log("FB: 网桥不可用（无 interconnect 能力或实例获取失败）")
    if (manual) {
      // 手环发起失败不分类：无互联能力与超时统一提示「网桥连接失败」
      showToast({ message: "网桥连接失败" })
      closeBridgeSwitch()
    }
    return Promise.resolve(false)
  }
  st.manualOffUntil = 0
  if (st.active) return Promise.resolve(true)
  if (st.hsPromise) return st.hsPromise
  st.hsPromise = new Promise(function (resolve) {
    // 结算握手：ok=false 表示被主动断开/通道断开而取消，不能一律当成功
    st.hsResolve = function (ok) {
      clearTimeout(st.hsTimer)
      st.hsPromise = null
      st.hsTimer = null
      resolve(ok === true)
    }
    st.hsTimer = setTimeout(function () {
      st.hsPromise = null
      st.hsResolve = null
      st.hsTimer = null
      st.hsInitiated = false
      st.hsCoolUntil = Date.now() + HS_COOL_MS
      console.log("FB: 握手超时")
      // 仅手动开启时提示失败：手环发起失败统一「网桥连接失败」并自动关闭开关；自动重试失败静默
      if (manual) {
        showToast({ message: "网桥连接失败" })
        closeBridgeSwitch()
      }
      resolve(false)
    }, timeout || HS_TIMEOUT)
    st.hsInitiated = true
    sendHs(0)
  })
  return st.hsPromise
}

// 插件主动握手成功（手环被连上）：自动启用「启用网桥」开关并提示。
// 先同步 global 标记再异步落盘，确保 bridgeEnabled() 立即为 true、请求走桥
function openBridgeSwitch() {
  if (typeof global !== "undefined" && global) {
    if (!global.APP_SETTING) global.APP_SETTING = {}
    global.APP_SETTING.bridgeEnabled = true
  }
  settings.update({ bridgeEnabled: true }).catch(function () {})
  showToast({ message: "网桥连接成功" })
  console.log("FB: 插件握手成功，已自动启用网桥开关")
}

// 握手失败：自动关闭「启用网桥」开关。
// 先同步 global 标记再异步落盘，避免 storage 落盘期间 bridgeEnabled() 读到旧值继续走桥
function closeBridgeSwitch() {
  if (typeof global !== "undefined" && global) {
    if (!global.APP_SETTING) global.APP_SETTING = {}
    global.APP_SETTING.bridgeEnabled = false
  }
  settings.update({ bridgeEnabled: false }).catch(function () {})
  console.log("FB: 握手失败，已自动关闭启用网桥开关")
}

// 停用桥接（由设置页开关关闭触发，手环主动断开）。
// FetchBridge 协议没有「快应用主动断开」消息，插件侧会话在闲置后自动过期，无需通知
export function disconnect() {
  const st = state()
  // 静默窗口：断开瞬间若手机端的握手段还在飞，回包到达时不再把桥激活
  st.manualOffUntil = Date.now() + MANUAL_OFF_MS
  deactivateBridge("已停用网桥", "网桥主动断开")
}

// 分片 ACK：ack = 已按序连续收到的分片数（= 下一个仍缺失的 seq，收齐时 = chunkCount）
function sendAck(id, ack) {
  send({ tag: "fetch-ack", id: id, ack: ack })
}

// fetch 响应头：错误（ok=false）直接失败；单消息直接解码；分片暂存头部等待 fetch-chunk
function handleFetchHeader(msg) {
  const st = state()
  const id = msg.id || ""
  const req = st.pending[id]
  if (!req) return
  const resp = msg.resp || {}
  if (resp.ok === false) {
    // 错误响应：v1 形态 {ok:false, status:0, statusText:"<错误描述>"}
    clearTimeout(req.timer)
    delete st.pending[id]
    failReq(req, resp.statusText || "网桥请求失败", resp.status || 0)
    return
  }
  if (resp.stream) {
    // 未协商 v4（本端声明 version 3），防御性拒绝
    clearTimeout(req.timer)
    delete st.pending[id]
    failReq(req, "网桥返回了不支持的流式响应", 0)
    return
  }
  if (!resp.chunked) {
    // 单消息模式：直接解码（首响应前协商未完成时的 v1 兜底路径也走这里）
    clearTimeout(req.timer)
    delete st.pending[id]
    let body
    try {
      body = decodeSingleBody(resp)
    } catch (e) {
      failReq(req, "网桥响应解码失败", 0)
      return
    }
    successReq(req, resp.status, parseBody(body, req.responseType, resp.headers), resp.headers)
    return
  }
  // 分片模式：暂存头部元信息，按 seq 落位乱序缓存
  req.header = resp
  req.chunks = new Array(resp.chunkCount || 0)
  req.received = 0
  // resp.ack === true 表示插件启用了滑动窗口流控，必须增量回送 fetch-ack
  req.ackPaced = resp.ack === true
  req.ackedUpto = 0
  console.log("FB: 分片响应 id=" + id + " chunkCount=" + resp.chunkCount + " ack=" + req.ackPaced)
}

// 分片：解码落位；重复分片（go-back-N 重传）忽略数据但回当前 ACK；
// 每收到新分片推进连续前沿并回累计 ACK（增量 ACK 是流控不死锁的前提）
function handleFetchChunk(msg) {
  const st = state()
  const id = msg.id || ""
  const req = st.pending[id]
  if (!req || !req.header) return
  const seq = msg.seq | 0
  if (req.chunks[seq]) {
    if (req.ackPaced) sendAck(id, req.ackedUpto)
    return
  }
  let bytes
  try {
    bytes = decodeBody(msg.data || "", req.header.bodyEncoding || "base64")
  } catch (e) {
    clearTimeout(req.timer)
    delete st.pending[id]
    failReq(req, "网桥分片解码失败", 0)
    return
  }
  req.chunks[seq] = bytes
  req.received++
  if (req.ackPaced) {
    while (req.chunks[req.ackedUpto]) req.ackedUpto++
    sendAck(id, req.ackedUpto)
  }
  if (req.received >= (req.header.chunkCount || 0)) finalizePending(id)
}

// 分片收齐：按 seq 顺序拼接 → 长度校验 → 解码为文本/字节
function finalizePending(id) {
  const st = state()
  const req = st.pending[id]
  if (!req) return
  clearTimeout(req.timer)
  delete st.pending[id]
  const header = req.header
  let total = header.totalBytes
  if (typeof total !== "number" || total <= 0) {
    total = 0
    for (let i = 0; i < header.chunkCount; i++) total += (req.chunks[i] || {}).length || 0
  }
  const buf = new Uint8Array(total)
  let offset = 0
  for (let i = 0; i < header.chunkCount; i++) {
    const part = req.chunks[i]
    if (!part) {
      failReq(req, "网桥分片缺失 " + i, 0)
      return
    }
    buf.set(part, offset)
    offset += part.length
  }
  if (offset !== total) {
    failReq(req, "网桥响应长度不匹配", 0)
    return
  }
  let body
  try {
    if (header.compression && header.compression !== "none") {
      throw new Error("unsupported compression: " + header.compression)
    }
    body = header.raw ? buf : utf8ToString(buf)
  } catch (e) {
    failReq(req, "网桥响应解码失败", 0)
    return
  }
  successReq(req, header.status, parseBody(body, req.responseType, header.headers), header.headers)
}

// 统一请求入口（供 api.js 分流）：
// 桥已激活 → 走桥；握手失败冷却期内 → 直接回退原生 fetch（不再反复等待）；
// 否则尝试握手一次，成功走桥、失败回退原生 fetch
export function ensureFetch(params, fallback) {
  const st = state()
  if (st.active) {
    bridgeFetch(params)
    return
  }
  if (Date.now() < st.hsCoolUntil) {
    console.log("FB: 握手冷却中，回退原生 fetch")
    fallback(params)
    return
  }
  connect().then(function (ok) {
    if (ok) bridgeFetch(params)
    else fallback(params)
  })
}

// 网桥请求：回调形态与 @system.fetch 完全对齐
export function bridgeFetch(params) {
  const st = state()
  const c = getConn()
  if (!c) {
    console.log("FB: 网桥不可用（无 interconnect 能力或实例获取失败）")
    if (params.fail) params.fail("网桥不可用", 0)
    if (params.complete) params.complete()
    return
  }
  if (!st.active) {
    console.log("FB: 网桥未激活，请求直接失败")
    if (params.fail) params.fail("网桥未连接", 0)
    if (params.complete) params.complete()
    return
  }
  st.seq++
  const id = "fb_" + st.seq
  const method = (params.method || "GET").toUpperCase()
  // 请求体：协议只支持字符串，空串视为无 body
  let body = null
  if (params.data !== undefined && params.data !== null && params.data !== "") {
    body = typeof params.data === "string" ? params.data : JSON.stringify(params.data)
  }
  const headers = buildHeaders(params.header, body)
  const req = {
    id: id,
    responseType: params.responseType,
    success: params.success,
    fail: params.fail,
    complete: params.complete
  }
  req.timer = setTimeout(function () {
    if (st.pending[id]) {
      delete st.pending[id]
      failReq(req, "网桥请求超时", 0)
    }
  }, REQUEST_TIMEOUT)
  st.pending[id] = req
  console.log("FB: 发送请求 id=" + id + " " + method + " " + params.url)
  if (!send({
    tag: "fetch",
    id: id,
    url: params.url,
    options: {
      method: method,
      headers: headers,
      body: body,
      raw: false,
      followRedirects: true
    }
  })) {
    clearTimeout(req.timer)
    delete st.pending[id]
    failReq(req, "网桥发送失败", 0)
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s)
  } catch (e) {
    return null
  }
}

// 单消息响应解码：compression → bodyEncoding → raw 决定文本/字节
function decodeSingleBody(resp) {
  if (resp.compression && resp.compression !== "none") {
    throw new Error("unsupported compression: " + resp.compression)
  }
  // bodyEncoding 缺省按 v1 规则推断（raw=false⇒text, raw=true⇒base64）
  const enc = resp.bodyEncoding || (resp.raw ? "base64" : "text")
  if (enc === "text") return resp.body || ""
  const bytes = decodeBody(resp.body || "", enc)
  return resp.raw ? bytes : utf8ToString(bytes)
}

// body 解码：base64 / hex（协议分片场景必然是二者之一，不会是 text）
function decodeBody(text, encoding) {
  if (encoding === "hex") return hexToBytes(text)
  return base64ToBytes(text)
}

// 响应体自动解析（对齐 @system.fetch）：responseType=json 或 Content-Type 含 json 时
// JSON.parse，解析失败回退原字符串；其余类型原样返回
function parseBody(body, responseType, headers) {
  if (typeof body !== "string") return body
  let wantJson = responseType === "json"
  if (!wantJson && headers) {
    const ks = Object.keys(headers)
    for (let i = 0; i < ks.length; i++) {
      if (ks[i].toLowerCase() === "content-type" && /json/i.test(String(headers[ks[i]]))) {
        wantJson = true
        break
      }
    }
  }
  if (!wantJson) return body
  const parsed = safeParse(body)
  return parsed === null ? body : parsed
}

function successReq(req, code, data, headers) {
  console.log("FB: 请求完成 id=" + req.id + " status=" + code + " dataLen=" + (data === null || data === undefined ? 0 : typeof data === "string" ? data.length : typeof data === "object" ? JSON.stringify(data).length : "raw"))
  if (req.success) req.success({ code: code, data: data, headers: headers || {} })
  if (req.complete) req.complete()
}

function failReq(req, msg, code) {
  console.log("FB: 请求失败 id=" + req.id + " msg=" + msg + " code=" + code)
  if (req.fail) req.fail(String(msg || "网桥请求失败"), code || 0)
  if (req.complete) req.complete()
}

// 构造请求头：带请求体却没声明 Content-Type 时按内容补全默认值，对齐原生 fetch
function buildHeaders(header, body) {
  const h = Object.assign({}, header || {})
  if (body !== null && body !== undefined && body !== "") {
    const hasCT = Object.keys(h).some(function (k) {
      return k.toLowerCase() === "content-type"
    })
    if (!hasCT) {
      const first = String(body).replace(/^\s+/, "").charAt(0)
      h["Content-Type"] = first === "{" || first === "["
        ? "application/json;charset=UTF-8"
        : "application/x-www-form-urlencoded"
    }
  }
  return h
}

// base64 解码查表：模块级惰性单例（分片场景每片都解码，避免重复建表）
const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
let B64_LOOKUP = null
function getLookup() {
  if (!B64_LOOKUP) {
    B64_LOOKUP = new Int8Array(128)
    for (let i = 0; i < 128; i++) B64_LOOKUP[i] = -1
    for (let i = 0; i < BASE64_CHARS.length; i++) B64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i
  }
  return B64_LOOKUP
}

function base64ToBytes(base64) {
  const lookup = getLookup()
  base64 = base64.replace(/[^A-Za-z0-9+/=]/g, "")
  const len = base64.length
  let padding = 0
  if (len > 0 && base64.charAt(len - 1) === "=") padding++
  if (len > 1 && base64.charAt(len - 2) === "=") padding++
  let bufLen = Math.floor((len * 3) / 4 - padding)
  if (bufLen < 0) bufLen = 0
  const bytes = new Uint8Array(bufLen)
  let p = 0
  for (let i = 0; i < len; i += 4) {
    const enc1 = lookup[base64.charCodeAt(i)]
    const enc2 = lookup[base64.charCodeAt(i + 1)]
    const enc3 = lookup[base64.charCodeAt(i + 2)]
    const enc4 = lookup[base64.charCodeAt(i + 3)]
    bytes[p++] = (enc1 << 2) | (enc2 >> 4)
    if (base64.charAt(i + 2) !== "=") {
      bytes[p++] = ((enc2 & 15) << 4) | (enc3 >> 2)
    }
    if (base64.charAt(i + 3) !== "=") {
      bytes[p++] = ((enc3 & 3) << 6) | enc4
    }
  }
  return bytes
}

function hexToBytes(s) {
  const len = (s.length / 2) | 0
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = parseInt(s.substr(i * 2, 2), 16)
  }
  return bytes
}

// UTF-8 字节数组还原为字符串（4 字节/代理对处理）
function utf8ToString(bytes) {
  const codes = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b < 0x80) {
      codes.push(b)
    } else if (b < 0xe0 && i + 1 < bytes.length && (bytes[i + 1] & 0xc0) === 0x80) {
      codes.push(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f))
      i += 1
    } else if (b < 0xf0 && i + 2 < bytes.length && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      codes.push(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f))
      i += 2
    } else if (b >= 0xf0 && i + 3 < bytes.length && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80 && (bytes[i + 3] & 0xc0) === 0x80) {
      const cp = (((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f)) - 0x10000
      codes.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff))
      i += 3
    } else {
      codes.push(0xfffd)
    }
  }
  const CHUNK = 8192
  const parts = []
  for (let i = 0; i < codes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, codes.slice(i, i + CHUNK)))
  }
  return parts.join("")
}
