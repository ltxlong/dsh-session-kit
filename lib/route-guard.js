/**
 * 权鉴方案：插件 HTTP 路由的统一入口栅栏（dsh-session-kit）。
 *
 * 背景（DSH ≥ 0.2.2-rc.2 的准入模型，见升级指南 connection-page-peer）：
 * `dsh-host-webserver` 的 `register` 现在默认 `auth: 'required'`。请求先由宿主
 * 经 `webserver/authorize` 准入——Connection 与 token provider 完成凭证校验，
 * 以及 Host/Origin、DNS rebinding、Fetch-Metadata 栅栏——未准入根本进不到
 * handler；准入得到的 Peer 作为 handler 的第三个参数传入：`handler(req, res, peer?)`。
 *
 * 因此本插件【不再】自己调 `connection.admit(req)` 做二次准入：在 0.3 上那次
 * 调用会抛错，把每一条路由（含全部设置页）打成 403 `auth-error`。栅栏只保留
 * 仍属插件职责的两件事，被 index.js / memory.js / task.js 三个注册点复用：
 *   - owner-only：`peer.principal.kind !== 'owner'` → 403（PrincipalMap 当前
 *     只有 owner 一种；缺省即拒绝，绝不缺省放行）
 *   - fail-closed：拿不到 Peer（匿名路由、宿主未就绪）→ 503，而不是放行
 *
 * 三条硬约束：
 *   1. 判定必须在读取 body 之前完成 —— 拒绝请求不该消耗请求体。
 *   2. 不硬注入 connection / webServer：本插件也可能被装在无 Web 载体的组合里，
 *      硬注入会让插件整体不激活；缺失时回 503 比「静默不加载」更容易诊断。
 *   3. 本模块零依赖、不 import 任何宿主包，避免与 index.js 形成循环依赖。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ⚠️ 新增 HTTP 路由时必读（这是唯一的正确做法）
 * ═══════════════════════════════════════════════════════════════════════
 * 本插件所有路由都是 `ctx.webServer.register({ kind: 'exact' })` 自注册的，
 * 宿主不会给它们做任何鉴权。因此新增路由**绝不允许**直接调用
 * `ctx.webServer.register(...)`，必须走所在模块已有的包装器：
 *
 *   · lib/index.js   —— 用同文件内的 `handle(path, fn, options)`
 *   · lib/memory.js  —— 用 installMemoryFeature 内的 `handle(path, handler, routeOptions)`
 *   · lib/task.js    —— 用与 tasks 路由相同的 `fenceRoute({...}) ? taskHandler(...) : undefined` 包装
 *
 * 正确示例（index.js / memory.js）：
 *     handle('/dsh-session-kit/xxx', async (req, res) => { ... });
 *
 * 正确示例（task.js）：
 *     handler: (req, res, peer) => (fenceRoute({ req, res, respond, peer }) ? fn(req, res) : undefined)
 *
 * 包装器已替你完成两件事，不需要重复做：
 *     1. 鉴权（校验宿主传入的 Peer：owner-only + 无 Peer 即 fail-closed）；
 *     2. POST 强制 application/json。
 * 包装器内部已接住 handler 的第三个参数 peer，业务 handler 签名保持 (req, res) 不变。
 *
 * 例外：将来若有二进制上传或流式上行路由，传 `{ jsonBody: false }`
 * （index.js / memory.js）或 `fenceRoute({ ..., jsonBody: false })`（task.js）
 * 显式豁免内容类型门禁 —— 鉴权仍然保留，不可豁免。
 *
 * 自检方法（新增路由后手工跑一遍，确认注册点仍然只有 3 处）：
 *     grep -n "ctx.webServer.register(" lib/index.js lib/memory.js lib/task.js
 * 期望输出恰好 3 行。出现第 4 行就说明有新路由绕过了包装层。
 * （不要用 lib/*.js 通配：本文件的说明文字里也含有该字符串，会多出几行。）
 * ═══════════════════════════════════════════════════════════════════════
 */

/** 是否为 JSON 内容类型（允许 `application/json; charset=utf-8` 这类带参数写法）。 */
export function isJsonContentType(value) {
  return typeof value === 'string' && value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/**
 * 判断本次请求是否有权进入 handler。
 *
 * @param {object} peer - 宿主准入后传入 handler 的 Peer；未准入或匿名路由时为 undefined。
 * @returns {{ok: true} | {ok: false, status: number, code: string, message: string}}
 */
export function checkRouteAccess(peer) {
  if (peer === undefined || peer === null || typeof peer !== 'object') {
    return {
      ok: false,
      status: 503,
      code: 'auth-unavailable',
      message: 'DSH 认证服务未就绪或不可用，为保护数据安全已拒绝请求'
    };
  }

  /* 严格相等：缺省 kind 也拒绝。曾见「kind 存在且非 owner 才拒绝」的写法，
     那等于把缺失字段当成 owner，是 fail-open。 */
  if (peer.principal?.kind !== 'owner') {
    return { ok: false, status: 403, code: 'forbidden', message: '该操作需要 owner 权限' };
  }

  return { ok: true };
}

/**
 * 路由入口栅栏：鉴权 + 仅 POST 强制 JSON，两件事一次性做完。
 * 通过返回 true，调用方继续执行原 handler；不通过已在 res 上写完响应。
 *
 * @param {object} options
 * @param {object} options.req - node:http IncomingMessage。
 * @param {object} options.res - node:http ServerResponse。
 * @param {Function} options.respond - 该模块自己的 respond(res, status, payload)。
 * @param {object} [options.peer] - 宿主准入后传入的 Peer（handler 第三参，可能为 undefined）。
 * @param {boolean} [options.jsonBody=true] - POST 是否强制 application/json；
 *        将来若有二进制/流式上行路由，须显式传 false 豁免。
 * @returns {boolean} true=放行
 */
export function fenceRoute({ req, res, respond, peer, jsonBody = true }) {
  const verdict = checkRouteAccess(peer);
  if (verdict.ok !== true) {
    respond(res, verdict.status, { ok: false, error: { code: verdict.code, message: verdict.message } });
    return false;
  }

  /* 只在 POST 上判内容类型：GET/HEAD 无体，OPTIONS 与 405 语义由 handler 自己决定，
     不要在这里抢答，否则会改变既有端点的错误码。 */
  if (jsonBody === true && req.method === 'POST' && isJsonContentType(req.headers?.['content-type']) !== true) {
    respond(res, 415, { ok: false, error: { code: 'invalid-request', message: 'application/json required' } });
    return false;
  }

  return true;
}
