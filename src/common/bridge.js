// SimpleFetch 联网：通过 @system.interconnect 与手机端 AstroBox「SimpleFetch」插件通信。
// 部分设备不支持快应用原生 fetch（如小米手环 10 Pro），开启「启用 SimpleFetch」后网络请求经此通道转发。
// 协议：https://docs.b4qaq.cn/docs/simplefetch/protocol
// 消息顶层结构 {type, status, data}，type 以 SF_ 开头。
// 回调形态与 @system.fetch 对齐：success({code, data, headers}) / fail(msg, code) / complete()
import {showToast} from "@system.prompt"
import * as settings from "./settings.js"

let interconnectModule = null
try {
  interconnectModule = require("@system.interconnect")
} catch (e) {
  interconnectModule = null
}

const HS_TIMEOUT = 5000 // 握手超时：确认手机端已打开 SimpleFetch 插件并保持前台
const REQUEST_TIMEOUT = 60000 // 单个请求超时
const HS_COOL_MS = 10000 // 握手失败冷却：期间不再主动握手，请求直接回退原生 fetch
const HEARTBEAT_INTERVAL = 10000 // 心跳间隔（协议要求）
const HEARTBEAT_TIMEOUT = 5000 // 心跳超时（协议要求：5 秒内未收到 PONG 即断开桥接）

const STATE_KEY = "__velaai_bridge__"

// 跨页 JS 模块实例相互隔离：连接/握手状态/心跳/请求表/消息分发必须挂 global 单一实例，
// 否则各页各自 attach conn.onmessage 会互相覆盖（后挂载者截断前者的消息），请求也会互相串线
function state() {
  if (typeof global !== "undefined" && global && global[STATE_KEY]) return global[STATE_KEY]
  const s = {
    conn: null,
    connInitDone: false,
    open: false,
    active: false, // 桥接是否已激活（握手成功）
    hsPromise: null,
    hsResolve: null,
    hsTimer: null,
    hsCoolUntil: 0,
    heartbeatTimer: null,
    heartbeatTimeout: null,
    pending: {}, // 全应用共享请求表：id 全局唯一
    seq: 0
  }
  if (typeof global !== "undefined" && global) global[STATE_KEY] = s
  return s
}

// 是否支持 SimpleFetch（设备具备 @system.interconnect 能力）
export function bridgeSupported() {
  return !!interconnectModule
}

// 是否启用 SimpleFetch。
// 以 global.APP_SETTING 为准：设置页 toggle 时 update() 会同步写该标记（跨页共享、即时生效），
// 避免本页模块实例缓存过期导致「已关闭仍走 SimpleFetch」；仅当 global 从未初始化时才兜底读配置缓存
export function bridgeEnabled() {
  const g = typeof global !== "undefined" && global.APP_SETTING ? global.APP_SETTING.bridgeEnabled : undefined
  if (g !== undefined) return g === true
  const s = settings.getAll()
  return s && s.bridgeEnabled === true
}

// 桥接是否已激活（握手成功且心跳正常）
export function bridgeActive() {
  return state().active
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
      console.log("SF: 互联连接打开")
    }
    st.conn.onmessage = dispatch
    st.conn.onclose = function () {
      st.open = false
      deactivateBridge("互联连接已断开")
    }
    st.conn.onerror = function () {
      st.open = false
      deactivateBridge("互联连接异常")
    }
  }
  return st.conn
}

// 发送消息到手机端插件（失败静默，由上层超时/握手失败兜底）
function send(data) {
  const st = state()
  if (!st.conn) return false
  try {
    st.conn.send({ data: data, fail: function () {} })
    return true
  } catch (e) {
    return false
  }
}

// 消息分发：按 type 路由（SF_* 前缀）
function dispatch(event) {
  const st = state()
  const raw = event && event.data
  const parsed = typeof raw === "string" ? safeParse(raw) : raw
  if (!parsed || !parsed.type) {
    console.log("SF: 收到无法解析的消息：" + (typeof raw === "string" ? raw.substr(0, 120) : typeof raw))
    return
  }
  const type = parsed.type
  const status = parsed.status
  const d = parsed.data || {}
  if (type === "SF_HANDSHAKE") {
    // 手机发起握手：手表连接成功 → 自动启用 SimpleFetch 开关并提示，再回复 ACK 激活桥接
    console.log("SF: 手机发起握手")
    openBridgeSwitch()
    send({ type: "SF_HANDSHAKE_ACK", status: "OK", data: {} })
    activateBridge()
  } else if (type === "SF_HANDSHAKE_ACK") {
    console.log("SF: 收到握手确认")
    activateBridge()
  } else if (type === "SF_PONG") {
    // 心跳回复：清除超时
    if (st.heartbeatTimeout) {
      clearTimeout(st.heartbeatTimeout)
      st.heartbeatTimeout = null
    }
  } else if (type === "SF_CLOSE_BRIDGE") {
    // 手机要求关闭桥接：回复确认并停用
    send({ type: "SF_CLOSE_BRIDGE_ACK", status: "OK", data: {} })
    deactivateBridge("手机端关闭 SimpleFetch")
  } else if (type === "SF_RESPONSE") {
    console.log("SF: 收到响应 id=" + d.id + " status=" + status + " totalChunks=" + d.totalChunks)
    onResponse(status, d)
  } else if (type === "SF_SSE_EVENT" || type === "SF_SSE_END" || type === "SF_SSE_ERROR") {
    // 本应用不使用 SSE（chat 为 stream:false），忽略
    console.log("SF: 忽略SSE消息 type=" + type)
  } else {
    console.log("SF: 忽略未知type=" + type)
  }
}

// 激活桥接：置标记、启动心跳、结算等待中的握手
function activateBridge() {
  const st = state()
  st.active = true
  startHeartbeat()
  console.log("SF: 桥接握手成功")
  if (st.hsResolve) {
    clearTimeout(st.hsTimer)
    const r = st.hsResolve
    st.hsResolve = null
    st.hsTimer = null
    r(true)
  }
}

// 停用桥接：停心跳、置 inactive、结算握手等待、reject 所有在途请求
function deactivateBridge(msg) {
  const st = state()
  stopHeartbeat()
  st.active = false
  if (st.hsResolve) {
    clearTimeout(st.hsTimer)
    const r = st.hsResolve
    st.hsResolve = null
    st.hsTimer = null
    r(false)
  }
  const ids = Object.keys(st.pending)
  for (let i = 0; i < ids.length; i++) {
    const req = st.pending[ids[i]]
    if (req) {
      clearTimeout(req.timer)
      failReq(req, msg || "SimpleFetch 连接断开", 0)
    }
  }
  console.log("SF: 桥接停用 - " + (msg || "未知原因"))
}

// 心跳：每 10 秒 PING，5 秒内未收到 PONG 判定超时并断开桥接
function startHeartbeat() {
  const st = state()
  stopHeartbeat()
  st.heartbeatTimer = setInterval(function () {
    const ts = Date.now()
    send({ type: "SF_PING", data: { ts } })
    if (st.heartbeatTimeout) clearTimeout(st.heartbeatTimeout)
    st.heartbeatTimeout = setTimeout(function () {
      console.log("SF: 心跳超时，停用桥接")
      deactivateBridge("心跳超时")
    }, HEARTBEAT_TIMEOUT)
  }, HEARTBEAT_INTERVAL)
}

function stopHeartbeat() {
  const st = state()
  if (st.heartbeatTimer) {
    clearInterval(st.heartbeatTimer)
    st.heartbeatTimer = null
  }
  if (st.heartbeatTimeout) {
    clearTimeout(st.heartbeatTimeout)
    st.heartbeatTimeout = null
  }
}

// 主动发起握手（由设置页开关触发，强制尝试，不受冷却限制）
export function connect(timeout) {
  const st = state()
  const c = getConn()
  if (!c) {
    console.log("SF: SimpleFetch 不可用（无 interconnect 能力或实例获取失败）")
    showToast({ message: "请在 AstroBox 里安装 SimpleFetch 插件" })
    closeBridgeSwitch()
    return Promise.resolve(false)
  }
  if (st.active) return Promise.resolve(true)
  if (st.hsPromise) return st.hsPromise
  st.hsPromise = new Promise(function (resolve) {
    st.hsResolve = function () {
      clearTimeout(st.hsTimer)
      st.hsPromise = null
      st.hsTimer = null
      resolve(true)
    }
    st.hsTimer = setTimeout(function () {
      st.hsPromise = null
      st.hsResolve = null
      st.hsTimer = null
      st.hsCoolUntil = Date.now() + HS_COOL_MS
      console.log("SF: 握手超时")
      // 握手超时 = 手机端未响应（未安装 / 未开启插件），弹出安装提示并自动关闭开关
      showToast({ message: "请在 AstroBox 里安装 SimpleFetch 插件" })
      closeBridgeSwitch()
      resolve(false)
    }, timeout || HS_TIMEOUT)
    console.log("SF: 发送握手 SF_HANDSHAKE")
    send({ type: "SF_HANDSHAKE", data: {} })
  })
  return st.hsPromise
}

// 手机端主动握手成功（手表连接成功）：自动启用「启用 SimpleFetch」开关并提示。
// 先同步 global 标记再异步落盘，确保 bridgeEnabled() 立即为 true、请求走桥
function openBridgeSwitch() {
  if (typeof global !== "undefined" && global) {
    if (!global.APP_SETTING) global.APP_SETTING = {}
    global.APP_SETTING.bridgeEnabled = true
  }
  settings.update({ bridgeEnabled: true }).catch(function () {})
  showToast({ message: "已启用 SimpleFetch 插件" })
  console.log("SF: 手机握手成功，已自动启用 SimpleFetch 开关")
}

// 握手失败：自动关闭「启用 SimpleFetch」开关。
// 先同步 global 标记再异步落盘，避免 storage 落盘期间 bridgeEnabled() 读到旧值继续走桥
function closeBridgeSwitch() {
  if (typeof global !== "undefined" && global) {
    if (!global.APP_SETTING) global.APP_SETTING = {}
    global.APP_SETTING.bridgeEnabled = false
  }
  settings.update({ bridgeEnabled: false }).catch(function () {})
  console.log("SF: 握手失败，已自动关闭启用 SimpleFetch 开关")
}

// 停用桥接（由设置页开关关闭触发）
export function disconnect() {
  deactivateBridge("已停用 SimpleFetch")
}

// 响应处理：无分片直接返回；有分片按 chunk 收集、收齐后拼接 base64 解码
function onResponse(status, d) {
  const st = state()
  const req = st.pending[d.id]
  if (!req) return
  // 错误响应：status 非 'OK' 时直接填可读中文原因
  if (status !== "OK") {
    clearTimeout(req.timer)
    delete st.pending[d.id]
    failReq(req, status || "SimpleFetch 请求失败", d.statusCode || 0)
    return
  }
  const total = d.totalChunks
  // 无分片：body 为未经编码的原始字符串
  if (!total) {
    clearTimeout(req.timer)
    delete st.pending[d.id]
    const body = parseBody(d.body, req.responseType, d.headers)
    successReq(req, d.statusCode, body, d.headers)
    return
  }
  // 有分片：body 是「整体 base64 后的子串」，chunk 从 1 开始，仅首片带 statusCode/headers
  if (d.chunk === 1) {
    req.chunks = {}
    req.chunkTotal = total
    req.statusCode = d.statusCode
    req.headers = d.headers
  }
  if (!req.chunks) return // 未从首片开始则丢弃（协议要求按序发送）
  req.chunks[d.chunk] = d.body
  let count = 0
  for (const k in req.chunks) count++
  if (count >= req.chunkTotal) {
    clearTimeout(req.timer)
    delete st.pending[d.id]
    let assembled = ""
    for (let i = 1; i <= req.chunkTotal; i++) assembled += req.chunks[i] || ""
    let decoded = ""
    try {
      decoded = utf8ToString(base64ToBytes(assembled))
    } catch (e) {
      console.log("SF: 分片解码失败")
    }
    const body = parseBody(decoded, req.responseType, req.headers)
    successReq(req, req.statusCode, body, req.headers)
  }
}

// 解析响应体，对齐 @system.fetch 行为：
// responseType 为 text/arraybuffer/file 时不解析；json 时强制 JSON.parse；
// 未指定时按 Content-Type 自动判断 json
function parseBody(body, responseType, headers) {
  if (body === null || body === undefined || typeof body !== "string") return body
  if (responseType === "text" || responseType === "arraybuffer" || responseType === "file") return body
  if (responseType === "json") {
    try {
      return JSON.parse(body)
    } catch (e) {
      return body
    }
  }
  const contentType = (headers && (headers["content-type"] || headers["Content-Type"])) || ""
  if (/application\/json|text\/json/i.test(contentType)) {
    try {
      return JSON.parse(body)
    } catch (e) {
      return body
    }
  }
  return body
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

function successReq(req, code, data, headers) {
  console.log("SF: 请求完成 id=" + req.id + " status=" + code + " dataLen=" + (data === null || data === undefined ? 0 : typeof data === "string" ? data.length : "obj"))
  if (req.success) req.success({ code: code, data: data, headers: headers || {} })
  if (req.complete) req.complete()
}

function failReq(req, msg, code) {
  console.log("SF: 请求失败 id=" + req.id + " msg=" + msg + " code=" + code)
  if (req.fail) req.fail(String(msg || "SimpleFetch 请求失败"), code || 0)
  if (req.complete) req.complete()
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
    console.log("SF: 握手冷却中，回退原生 fetch")
    fallback(params)
    return
  }
  connect().then(function (ok) {
    if (ok) bridgeFetch(params)
    else fallback(params)
  })
}

// SimpleFetch 请求：回调形态与 @system.fetch 完全对齐
export function bridgeFetch(params) {
  const st = state()
  const c = getConn()
  if (!c) {
    console.log("SF: SimpleFetch 不可用（无 interconnect 能力或实例获取失败）")
    if (params.fail) params.fail("SimpleFetch 不可用", 0)
    if (params.complete) params.complete()
    return
  }
  if (!st.active) {
    console.log("SF: SimpleFetch 未激活，请求直接失败")
    if (params.fail) params.fail("SimpleFetch 未连接", 0)
    if (params.complete) params.complete()
    return
  }
  st.seq++
  const id = "sf_" + st.seq
  const method = (params.method || "GET").toUpperCase()
  // 请求体：与原生 fetch 对齐，空串视为无 body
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
      failReq(req, "SimpleFetch 请求超时", 0)
    }
  }, REQUEST_TIMEOUT)
  st.pending[id] = req
  console.log("SF: 发送请求 id=" + id + " " + method + " " + params.url)
  if (!send({
    type: "SF_REQUEST",
    data: {
      id: id,
      url: encodeURI(params.url),
      method: method,
      headers: headers,
      body: body,
      sse: false,
      timeout: REQUEST_TIMEOUT
    }
  })) {
    clearTimeout(req.timer)
    delete st.pending[id]
    failReq(req, "SimpleFetch 发送失败", 0)
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s)
  } catch (e) {
    return null
  }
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
