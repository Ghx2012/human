// ———— 人机验证 Demo 服务 · 零依赖 ————
//
// 运行：node human-verify/demo/server.mjs（或在工作区根目录 npm run demo）
// 环境变量：
//   PORT           监听端口，默认 5180
//   HOST           监听地址，默认 127.0.0.1
//   HV_DEMO_DEBUG  设为 0 时不再随题目下发 testAnswer（此时“自动作答”按钮不可用）
//
// 这个 demo 服务复刻了 FOLIO 账号服务里的 /api/verify/challenge 与 /api/verify/answer，
// 另外多了一个 /api/demo/submit 模拟“业务接口核销一次性通行证”。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHumanVerify } from '../server.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const PORT = Number(process.env.PORT) || 5180
const HOST = process.env.HOST || '127.0.0.1'
const DEBUG = process.env.HV_DEMO_DEBUG !== '0'
const TYPES = [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate', 'input' ]

// 每种题型一个独立实例：demo 页面可以指定要看哪种题型
const engines = {}

for(const type of TYPES)
{
    engines[type] = createHumanVerify({
        types: [ type ],
        debugAnswers: DEBUG,
        challengeRateLimit: { windowMs: 60 * 1000, max: 120 }
    })
}

// 题目 id -> 题型（交卷时据此找到对应的引擎）
const challengeTypes = new Map()

function clientIp(request)
{
    return request.socket.remoteAddress || ''
}

function sendJson(response, status, data)
{
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    })
    response.end(JSON.stringify(data))
}

function readJsonBody(request)
{
    return new Promise((resolve) =>
    {
        const chunks = []
        let size = 0
        let done = false

        const finish = (value) =>
        {
            if(done)
                return

            done = true
            resolve(value)
        }

        request.on('data', (chunk) =>
        {
            size += chunk.length

            if(size > 64 * 1024)
            {
                finish(null)
                request.destroy()
                return
            }

            chunks.push(chunk)
        })

        request.on('end', () =>
        {
            try
            {
                const text = Buffer.concat(chunks).toString('utf8')

                finish(text ? JSON.parse(text) : {})
            }
            catch
            {
                finish(null)
            }
        })

        request.on('error', () => finish(null))
    })
}

const STATIC = {
    '/': { file: path.join(HERE, 'index.html'), type: 'text/html; charset=utf-8' },
    '/index.html': { file: path.join(HERE, 'index.html'), type: 'text/html; charset=utf-8' },
    '/demo.js': { file: path.join(HERE, 'demo.js'), type: 'text/javascript; charset=utf-8' },
    '/client.js': { file: path.join(PACKAGE_DIR, 'client.js'), type: 'text/javascript; charset=utf-8' },
    '/human-verify.css': { file: path.join(PACKAGE_DIR, 'human-verify.css'), type: 'text/css; charset=utf-8' }
}

function serveStatic(response, entry)
{
    try
    {
        const content = fs.readFileSync(entry.file)

        response.writeHead(200, {
            'Content-Type': entry.type,
            'Cache-Control': 'no-store'
        })
        response.end(content)
    }
    catch
    {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
    }
}

// —— POST /api/verify/challenge ——
// 请求：{ action, type? }（type 也可以通过 ?type=slider 传）
async function handleChallenge(request, response, url)
{
    const body = await readJsonBody(request)

    if(body === null)
        return sendJson(response, 400, { ok: false, error: 'server' })

    const action = String(body.action || '').trim().slice(0, 32)
    const forced = String(body.type || url.searchParams.get('type') || '').trim()
    const type = TYPES.includes(forced)
        ? forced
        : TYPES[Math.floor(Math.random() * TYPES.length)]
    const result = engines[type].issueChallenge({ action, ip: clientIp(request) })

    if(!result.ok)
        return sendJson(response, 429, result.retryAfter
            ? { ok: false, error: result.error || 'rate', retryAfter: result.retryAfter }
            : { ok: false, error: result.error || 'rate' })

    challengeTypes.set(result.challenge.id, type)

    // 没人交卷的题会一直留在表里：超过上限淘汰最旧的，避免长期运行时缓慢增长
    while(challengeTypes.size > 5000)
    {
        const oldest = challengeTypes.keys().next().value

        if(oldest === undefined)
            break

        challengeTypes.delete(oldest)
    }

    sendJson(response, 200, { ok: true, challenge: result.challenge })
}

// —— POST /api/verify/answer ——
// 请求：{ id, answer, behavior }；通过返回一次性通行证 token
async function handleAnswer(request, response)
{
    const body = await readJsonBody(request)

    if(body === null)
        return sendJson(response, 400, { ok: false, error: 'failed', attemptsLeft: 0 })

    const id = typeof body.id === 'string' ? body.id : ''
    const type = challengeTypes.get(id)
    const engine = type ? engines[type] : null
    const result = engine
        ? engine.verifyAnswer({
            id,
            ip: clientIp(request),
            answer: body.answer,
            behavior: body.behavior
        })
        : { ok: false, error: 'expired' }

    if(result.ok)
    {
        challengeTypes.delete(id)

        return sendJson(response, 200, { ok: true, token: result.token, expiresIn: result.expiresIn })
    }

    if(result.error === 'expired')
    {
        challengeTypes.delete(id)

        return sendJson(response, 410, { ok: false, error: 'expired' })
    }

    if(result.attemptsLeft === 0)
        challengeTypes.delete(id)

    sendJson(response, 400, { ok: false, error: 'failed', attemptsLeft: result.attemptsLeft })
}

// —— POST /api/demo/submit ——
// 模拟“业务接口”：必须带有效的一次性通行证，验证动作 + IP，用完就核销
async function handleDemoSubmit(request, response)
{
    const body = await readJsonBody(request)

    if(body === null)
        return sendJson(response, 400, { ok: false, error: 'server' })

    const action = String(body.action || 'login').trim().slice(0, 32) || 'login'
    const token = typeof body.verifyToken === 'string' ? body.verifyToken : ''
    const ip = clientIp(request)

    if(!token)
        return sendJson(response, 403, { ok: false, error: 'captcha' })

    // 通行证存在哪个题型引擎的 passes 里只有它自己知道：逐个 peek 找到归属
    let owner = null
    let peek = { ok: false, error: 'missing' }

    for(const type of TYPES)
    {
        const result = engines[type].peekPass(token, { action, ip })

        if(result.ok || result.error !== 'missing')
        {
            owner = engines[type]
            peek = result
            break
        }
    }

    if(!peek.ok)
        return sendJson(response, 403, { ok: false, error: peek.error })

    if(!owner.consumePass(peek.record))
        return sendJson(response, 403, { ok: false, error: 'captcha' })

    sendJson(response, 200, {
        ok: true,
        message: `验证通过，${action} 成功（通行证已核销，再用一次会被拒）`
    })
}

const server = http.createServer(async (request, response) =>
{
    try
    {
        const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`)
        const method = (request.method || 'GET').toUpperCase()

        if(method === 'GET' && STATIC[url.pathname])
            return serveStatic(response, STATIC[url.pathname])

        if(method === 'POST' && url.pathname === '/api/verify/challenge')
            return await handleChallenge(request, response, url)

        if(method === 'POST' && url.pathname === '/api/verify/answer')
            return await handleAnswer(request, response)

        if(method === 'POST' && url.pathname === '/api/demo/submit')
            return await handleDemoSubmit(request, response)

        sendJson(response, 404, { ok: false, error: 'notFound' })
    }
    catch(error)
    {
        console.error('[demo] 处理请求出错：', error)

        if(!response.headersSent)
            sendJson(response, 500, { ok: false, error: 'server' })
        else
            response.end()
    }
})

server.on('error', (error) =>
{
    if(error && error.code === 'EADDRINUSE')
        console.error(`端口 ${PORT} 已被占用，换一个端口再试：PORT=5181 node human-verify/demo/server.mjs`)
    else
        console.error('[demo] 服务启动失败：', error)

    process.exit(1)
})

server.listen(PORT, HOST, () =>
{
    console.log(`人机验证 Demo 已启动：http://${HOST}:${PORT}/`)

    if(DEBUG)
        console.log('提示：当前会随题目下发 testAnswer（供页面上的“自动作答”演示按钮使用）；设 HV_DEMO_DEBUG=0 可关闭')
})

for(const signal of [ 'SIGINT', 'SIGTERM' ])
{
    process.on(signal, () =>
    {
        for(const type of TYPES)
            engines[type].dispose()

        server.close(() => process.exit(0))
        setTimeout(() => process.exit(0), 500).unref()
    })
}
