// DeepSeek API 封装：@system.fetch，OpenAI 兼容格式
import fetch from "@system.fetch"
import * as bridge from "./bridge.js"

const BASE = "https://api.deepseek.com"

// 统一请求入口：开启「启用 SimpleFetch」且设备支持互联通道时，请求改经手机端 AstroBox「SimpleFetch」转发；
// 桥未激活（未握手成功 / 握手失败冷却中）自动回退系统原生 fetch，行为与原来完全一致。
// bridgeEnabled() 以 global.APP_SETTING 为准，关闭开关后绝不走桥（修复此前关闭后仍走桥的回归）
function doFetch(params) {
  if (bridge.bridgeSupported() && bridge.bridgeEnabled()) {
    bridge.ensureFetch(params, function (p) {
      fetch.fetch(p)
    })
    return
  }
  fetch.fetch(params)
}

function safeParse(s) {
  try {
    return JSON.parse(s)
  } catch (e) {
    return null
  }
}

function errMsg(data, code) {
  if (data && data.error && data.error.message) return data.error.message
  return "HTTP " + code
}

// 余额不足判定：HTTP 402（Payment Required），或服务端错误码/文案含 balance / insufficient
function isBalanceErr(data, code) {
  if (code === 402) return true
  if (!data) return false
  const e = data.error
  if (!e) return false
  const msg = String(e.message || "") + " " + String(e.type || "") + " " + String(e.code || "")
  return /balance|insufficient/i.test(msg)
}

function request(method, path, apiKey, body, base) {
  return new Promise(function (resolve, reject) {
    doFetch({
      url: (base || BASE) + path,
      method: method,
      header: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey
      },
      data: body ? JSON.stringify(body) : "",
      responseType: "json",
      success: function (res) {
        const data = typeof res.data === "string" ? safeParse(res.data) : res.data
        if (res.code >= 200 && res.code < 300) {
          if (data === null) {
            reject(new Error("返回数据异常"))
          } else {
            resolve(data)
          }
        } else if (res.code === 401 || res.code === 403) {
          // API key 无效/无权限：统一文案并打上分类标记
          const err = new Error("API key 错误")
          err.kind = "apikey"
          reject(err)
        } else if (isBalanceErr(data, res.code)) {
          // 余额不足：统一显示「余额不足」
          const err = new Error("余额不足")
          err.kind = "balance"
          reject(err)
        } else {
          // 其余 HTTP 错误：透出服务端返回信息
          const err = new Error(errMsg(data, res.code))
          err.kind = "server"
          reject(err)
        }
      },
      fail: function (data, code) {
        // 部分 Vela 版本会把 HTTP 4xx/5xx 也丢到 fail（code 即 HTTP 状态码）：
        // 有 HTTP 响应时按 HTTP 错误分类（key 错误/服务端信息），只有完全无响应才视为未联网
        if (code >= 400 && code <= 599) {
          if (isBalanceErr(data, code)) {
            const err = new Error("余额不足")
            err.kind = "balance"
            reject(err)
            return
          }
          if (code === 401 || code === 403) {
            const err = new Error("API key 错误")
            err.kind = "apikey"
            reject(err)
          } else {
            const err = new Error(errMsg(data, code))
            err.kind = "server"
            reject(err)
          }
          return
        }
        // 网络层失败（无 HTTP 响应，如未联网/超时/DNS 失败）
        const err = new Error("网络未连接")
        err.kind = "network"
        reject(err)
      }
    })
  })
}

// 网络连通性探测：访问一个稳定站点（百度），能正常响应即视为有网
// 用于区分「真无网络」与「请求网址本身有问题」
export function probeNetwork() {
  return new Promise(function (resolve) {
    doFetch({
      url: "https://www.baidu.com",
      method: "GET",
      responseType: "text",
      success: function () {
        resolve(true)
      },
      fail: function () {
        resolve(false)
      },
      complete: function () {}
    })
  })
}

// 探测请求网址本身是否可达：只要收到任何 HTTP 响应（含 4xx/5xx）就算「有反应」
// 用于区分「API key 错误」（网址可达、服务端有响应）与「请求网址错误」（网址根本不通）
export function probeBaseUrl(baseUrl) {
  return new Promise(function (resolve) {
    doFetch({
      url: baseUrl || BASE,
      method: "GET",
      responseType: "text",
      success: function () {
        resolve(true)
      },
      fail: function (data, code) {
        // 部分 Vela 版本把 HTTP 4xx/5xx 丢到 fail（code 即 HTTP 状态码）：有 HTTP 响应也算可达
        if (code >= 400 && code <= 599) {
          resolve(true)
        } else {
          resolve(false)
        }
      },
      complete: function () {}
    })
  })
}

// 对话补全。opts: {apiKey, model, messages, system, temperature, maxTokens, thinking}
// 返回 {content, usage}
export async function chat(opts) {
  const msgs = []
  if (opts.system) msgs.push({ role: "system", content: opts.system })
  for (let i = 0; i < opts.messages.length; i++) {
    const m = opts.messages[i]
    msgs.push({ role: m.role, content: m.content })
  }
  const body = {
    model: opts.model,
    messages: msgs,
    stream: false,
    temperature: opts.temperature
  }
  if (opts.maxTokens !== "" && opts.maxTokens !== undefined && opts.maxTokens !== null) {
    body.max_tokens = parseInt(opts.maxTokens, 10)
  }
  // 深度思考：仅开启时传（thinking 模型支持，其余模型会忽略或报错）
  if (opts.thinking) body.thinking = { type: "enabled" }

  const data = await request("POST", "/chat/completions", opts.apiKey, body, opts.baseUrl)
  if (!data.choices || !data.choices.length || !data.choices[0].message) {
    throw new Error("返回数据异常")
  }
  return {
    content: data.choices[0].message.content,
    usage: data.usage || null
  }
}

// 模型列表：GET /models，返回模型 id 数组
export async function listModels(apiKey, baseUrl) {
  const data = await request("GET", "/models", apiKey, null, baseUrl)
  if (!data.data || !data.data.length) {
    throw new Error("返回数据异常")
  }
  const ids = []
  for (let i = 0; i < data.data.length; i++) {
    ids.push(data.data[i].id)
  }
  return ids
}

// 余额查询：格式化为 "500¥+7$" 紧凑风格（去掉多余小数零）
function trimNum(s) {
  const f = parseFloat(s)
  return isNaN(f) ? String(s) : String(f)
}

export async function balance(apiKey, baseUrl) {
  const data = await request("GET", "/user/balance", apiKey, null, baseUrl)
  if (!data.balance_infos || !data.balance_infos.length) {
    throw new Error("返回数据异常")
  }
  let cny = ""
  let usd = ""
  for (let i = 0; i < data.balance_infos.length; i++) {
    const info = data.balance_infos[i]
    if (info.currency === "CNY") cny = info.total_balance
    else if (info.currency === "USD") usd = info.total_balance
  }
  let text = trimNum(cny) + "¥"
  if (usd) text += "+" + trimNum(usd) + "$"
  return text
}
