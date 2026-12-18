// ———— 把人机验证一键应用到 FOLIO-2025-ALL ————
//
// 这个脚本在 FOLIO-2025-ALL 上做两件事：
//   1. 把 human-verify/ 模块复制到 shared/human-verify/（server.js / client.js / human-verify.css / package.json / README.md）
//   2. 给现有文件打补丁（全部幂等，重复运行不会重复插入）：
//        account-login/server/account-server.js   接入 /api/verify/* 路由；login / register 强制校验 verifyToken
//        sources/index.html                       登录卡插入人机验证挂载点 .js-account-verify
//        sources/Game/Account.js                  创建 HumanVerify、提交时带 verifyToken、失败时按需重置
//        sources/style/account.styl               验证组件的外边距
//        account-login/client/*                   旧版独立客户端副本同步接入
//        .env.example                             补充 HUMAN_VERIFY* 配置说明
//        tests/points-api.test.mjs                测试环境关掉人机验证（HUMAN_VERIFY=off）
//        tests/car-factory-api.test.mjs           同上
//        复制 tests/human-verify-api.test.mjs     人机验证集成测试
//
// 被修改的原文件会先备份到 <target>/human-verify-backup/（保留首次备份，重复运行不覆盖）。
//
// 用法（在 人机验证 目录下）：
//   node apply-to-folio.mjs                         默认目标：..\FOLIO-2025-ALL（即桌面\code\FOLIO-2025-ALL）
//   node apply-to-folio.mjs "D:\somewhere\FOLIO-2025-ALL"
//   node apply-to-folio.mjs --dry-run               只检查不写盘
//
// 说明：脚本对 FOLIO 的 git 未提交改动很友好 —— 只做精确文本插入，找不到锚点就报错退出，不会覆盖任何东西。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const sourceDir = path.join(here, 'human-verify')
const runtimeFiles = [ 'server.js', 'client.js', 'human-verify.css', 'package.json', 'README.md' ]

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const targetArg = args.find((arg) => !arg.startsWith('--'))
const targetDir = path.resolve(targetArg || path.join(here, '..', 'FOLIO-2025-ALL'))
const backupRoot = path.join(targetDir, 'human-verify-backup')

// ———— 文件读写小工具（保留原文件换行风格，FOLIO 是 CRLF）————

function readText(file)
{
    const raw = fs.readFileSync(file, 'utf8')
    const crlf = raw.includes('\r\n')

    return { text: raw.replace(/\r\n/g, '\n'), crlf }
}

function writeText(file, text, crlf)
{
    const output = crlf ? text.replace(/\n/g, '\r\n') : text

    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, output, 'utf8')
}

function backupFile(relativePath)
{
    const target = path.join(backupRoot, relativePath)

    if(fs.existsSync(target))
        return target

    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(targetDir, relativePath), target)

    return target
}

// 只替换一次：find 必须在文件里唯一出现，不然宁可报错也不乱改
function replaceOnce(text, step)
{
    if(text.includes(step.marker))
        return { text, changed: false, skipped: true }

    const first = text.indexOf(step.find)

    if(first === -1)
        throw new Error(`找不到锚点（${step.name}）`)

    if(text.indexOf(step.find, first + 1) !== -1)
        throw new Error(`锚点不唯一（${step.name}）`)

    return {
        text: text.slice(0, first) + step.replace + text.slice(first + step.find.length),
        changed: true,
        skipped: false
    }
}

// ———— 补丁定义 ————
// 每个补丁：{ file, steps: [ { name, marker, find, replace } ] }
// marker 是“已经打过这个补丁”的指纹，用于幂等判断。

const patches = []

// ── 1. 账号服务：路由 + 登录 / 注册强制校验 ──

patches.push({
    file: 'account-login/server/account-server.js',
    steps: [
        {
            name: '接口注释：加人机验证接口与 captcha 错误码',
            marker: '//   POST /api/verify/challenge { action }',
            find: [
                '//   POST /api/register  { username, password }            -> { ok, token, user, progress }',
                '//   POST /api/login     { username, password }            -> { ok, token, user, progress }'
            ].join('\n'),
            replace: [
                '//   POST /api/register  { username, password, verifyToken } -> { ok, token, user, progress }（需先过人机验证）',
                '//   POST /api/login     { username, password, verifyToken } -> { ok, token, user, progress }（需先过人机验证）'
            ].join('\n')
        },
        {
            name: '接口注释：列出 /api/verify/*',
            marker: '//   POST /api/verify/answer',
            find: '//   GET  /api/ping                                       -> { ok, service }（登录界面的状态灯用）',
            replace: [
                '// 人机验证（HUMAN_VERIFY=off 时整段关闭）：',
                '//   POST /api/verify/challenge { action }                -> { ok, challenge }（发题，答案只在服务端内存）',
                '//   POST /api/verify/answer    { id, answer, behavior }  -> { ok, token, expiresIn }（判分，通过发一次性通行证）',
                '//   GET  /api/ping                                       -> { ok, service }（登录界面的状态灯用）'
            ].join('\n')
        },
        {
            name: '接口注释：错误码加 captcha',
            marker: '/ locked / ip / auth / server / captcha',
            find: '//   registered / notRegistered / wrongPassword / locked / ip / auth / server',
            replace: '//   registered / notRegistered / wrongPassword / locked / ip / auth / server / captcha'
        },
        {
            name: 'import 人机验证服务端',
            marker: "import { createHumanVerify } from '../../shared/human-verify/server.js'",
            find: "import { createCarFactory, ensureCarTables } from './car-factory.js'",
            replace: [
                "import { createCarFactory, ensureCarTables } from './car-factory.js'",
                "import { createHumanVerify } from '../../shared/human-verify/server.js'"
            ].join('\n')
        },
        {
            name: '初始化 humanVerify 实例',
            marker: 'const humanVerify = createHumanVerify(',
            find: 'function secretMatches(provided, expected)',
            replace: [
                '// —— 人机验证（Human Verify）——',
                '// 登录 / 注册前先过一道人机验证（点选文字 / 滑动拼图 / 工作量证明 / 图形找同 / 轨迹描线 / 旋转摆正 / 字符输入），通过后拿',
                '// 一次性通行证 verifyToken，提交登录 / 注册时带上，服务端核销后才继续。',
                '//   HUMAN_VERIFY=off                     关闭校验（本地调试 / 自动化测试用）',
                '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate,input  出题类型（默认 click,slider；pow 是无感工作量证明）',
                '//   HUMAN_VERIFY_TEST_MODE=1             测试模式：答案随题目下发（仅限自动化测试，线上切勿开启）',
                "const HUMAN_VERIFY_REQUIRED = process.env.HUMAN_VERIFY !== 'off'",
                "const HUMAN_VERIFY_TYPES = String(process.env.HUMAN_VERIFY_TYPES || 'click,slider')",
                "    .split(',')",
                '    .map((type) => type.trim().toLowerCase())',
                "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate', 'input' ].includes(type))",
                'const humanVerify = createHumanVerify({',
                "    types: HUMAN_VERIFY_TYPES.length ? HUMAN_VERIFY_TYPES : [ 'click', 'slider' ],",
                "    debugAnswers: process.env.HUMAN_VERIFY_TEST_MODE === '1'",
                '})',
                '',
                'function secretMatches(provided, expected)'
            ].join('\n')
        },
        {
            name: '新增 apiVerifyChallenge / apiVerifyAnswer 并改 apiRegister 前置校验',
            marker: 'async function apiVerifyChallenge(request, response)',
            find: 'async function apiRegister(request, response)\n{',
            replace: [
                '// —— 人机验证：发题 / 交卷 ——',
                '// 发题：按 action（login / register）出题，答案只在服务端内存里。',
                'async function apiVerifyChallenge(request, response)',
                '{',
                '    if(!HUMAN_VERIFY_REQUIRED)',
                "        return sendJson(response, 200, { ok: true, disabled: true })",
                '',
                '    const body = await readJsonBody(request)',
                "    const action = String((body && body.action) || '').trim().slice(0, 32)",
                '    const result = humanVerify.issueChallenge({ action, ip: clientIp(request) })',
                '',
                '    if(!result.ok)',
                "        return sendJson(response, 429, { error: result.error || 'rate', retryAfter: result.retryAfter })",
                '',
                '    sendJson(response, 200, { ok: true, challenge: result.challenge })',
                '}',
                '',
                '// 交卷：对了发一次性通行证（绑 action + IP + 有效期），错了扣次数',
                'async function apiVerifyAnswer(request, response)',
                '{',
                '    if(!HUMAN_VERIFY_REQUIRED)',
                "        return sendJson(response, 200, { ok: true, disabled: true })",
                '',
                '    const body = await readJsonBody(request)',
                '    const result = humanVerify.verifyAnswer({',
                '        id: body && body.id,',
                '        ip: clientIp(request),',
                '        answer: body && body.answer,',
                '        behavior: body && body.behavior',
                '    })',
                '',
                '    if(result.ok)',
                '        return sendJson(response, 200, { ok: true, token: result.token, expiresIn: result.expiresIn })',
                '',
                "    if(result.error === 'expired')",
                "        return sendJson(response, 410, { ok: false, error: 'expired' })",
                '',
                '    sendJson(response, 400, {',
                '        ok: false,',
                "        error: 'failed',",
                '        attemptsLeft: result.attemptsLeft',
                '    })',
                '}',
                '',
                'async function apiRegister(request, response)',
                '{'
            ].join('\n')
        },
        {
            name: 'apiRegister：校验通行证（peek）',
            marker: 'const verifyPass = HUMAN_VERIFY_REQUIRED',
            find: [
                '    if(!password)',
                "        return sendJson(response, 400, { error: 'password' })",
                '',
                '    // 格式都对上了才算一次"真的在注册"，从这里开始才计数',
                '    recordRegisterFromIp(ip)'
            ].join('\n'),
            replace: [
                '    if(!password)',
                "        return sendJson(response, 400, { error: 'password' })",
                '',
                '    // 人机验证：先核对一次性通行证（只核对不核销，等下面业务校验都过了再核销）',
                '    const verifyPass = HUMAN_VERIFY_REQUIRED',
                "        ? humanVerify.peekPass(body && body.verifyToken, { action: 'register', ip })",
                '        : { ok: true, record: null }',
                '',
                '    if(!verifyPass.ok)',
                "        return sendJson(response, 403, { error: 'captcha' })",
                '',
                '    // 格式都对上了才算一次"真的在注册"，从这里开始才计数',
                '    recordRegisterFromIp(ip)'
            ].join('\n')
        },
        {
            name: 'apiRegister：写库前核销通行证',
            marker: 'if(verifyPass.record && !humanVerify.consumePass(verifyPass.record))',
            find: [
                '    const print = passwordPrint(password)',
                '',
                "    const salt = crypto.randomBytes(16).toString('hex')"
            ].join('\n'),
            replace: [
                '    // 业务校验都过了：核销通行证，一票只能用一次',
                '    if(verifyPass.record && !humanVerify.consumePass(verifyPass.record))',
                "        return sendJson(response, 403, { error: 'captcha' })",
                '',
                '    const print = passwordPrint(password)',
                '',
                "    const salt = crypto.randomBytes(16).toString('hex')"
            ].join('\n')
        },
        {
            name: 'apiLogin：核对并立刻核销通行证',
            marker: '// 人机验证：通行证绑定 login 动作 + IP；核对后立刻核销',
            find: [
                '    if(isLoginIpThrottled(ip))',
                "        return sendJson(response, 429, { error: 'ip' })",
                '',
                "    const user = db.prepare('SELECT username, display, password_hash, salt, role FROM users WHERE username = ?').get(key)"
            ].join('\n'),
            replace: [
                '    if(isLoginIpThrottled(ip))',
                "        return sendJson(response, 429, { error: 'ip' })",
                '',
                '    // 人机验证：通行证绑定 login 动作 + IP；核对后立刻核销，',
                '    // 密码错了也得重新过验证，挡撞库也挡刷密码',
                '    if(HUMAN_VERIFY_REQUIRED)',
                '    {',
                "        const verifyPass = humanVerify.peekPass(body && body.verifyToken, { action: 'login', ip })",
                '',
                '        if(!verifyPass.ok || !humanVerify.consumePass(verifyPass.record))',
                "            return sendJson(response, 403, { error: 'captcha' })",
                '    }',
                '',
                "    const user = db.prepare('SELECT username, display, password_hash, salt, role FROM users WHERE username = ?').get(key)"
            ].join('\n')
        },
        {
            name: 'handleRequest 增加 /api/verify/* 路由',
            marker: "pathname === '/api/verify/challenge'",
            find: [
                "    if(request.method === 'POST' && pathname === '/api/register')",
                '        return route(apiRegister)(request, response)'
            ].join('\n'),
            replace: [
                '    // 人机验证：发题 / 交卷（登录、注册前先过这道）',
                "    if(request.method === 'POST' && pathname === '/api/verify/challenge')",
                '        return route(apiVerifyChallenge)(request, response)',
                '',
                "    if(request.method === 'POST' && pathname === '/api/verify/answer')",
                '        return route(apiVerifyAnswer)(request, response)',
                '',
                "    if(request.method === 'POST' && pathname === '/api/register')",
                '        return route(apiRegister)(request, response)'
            ].join('\n')
        }
    ]
})

// ── 2. 登录界面（sources/index.html）：插入人机验证挂载点 ──

patches.push({
    file: 'sources/index.html',
    steps: [
        {
            name: '登录卡插入 .js-account-verify 容器',
            marker: 'js-account-verify',
            find: '                    <div class="js-account-error account-error is-hidden" role="alert">',
            replace: [
                '                    <div class="js-account-verify account-verify"></div>',
                '',
                '                    <div class="js-account-error account-error is-hidden" role="alert">'
            ].join('\n')
        }
    ]
})

// ── 3. 游戏账号模块（sources/Game/Account.js）：接入 HumanVerify ──

patches.push({
    file: 'sources/Game/Account.js',
    steps: [
        {
            name: 'import HumanVerify 组件与样式',
            marker: "import { HumanVerify } from '../../shared/human-verify/client.js'",
            find: "import * as THREE from 'three/webgpu'",
            replace: [
                "import * as THREE from 'three/webgpu'",
                "import { HumanVerify } from '../../shared/human-verify/client.js'",
                "import '../../shared/human-verify/human-verify.css'"
            ].join('\n')
        },
        {
            name: 'ERROR_TEXT 增加 captcha',
            marker: "captcha: 'Please complete the human verification above first'",
            find: [
                "    server: 'The account service did not answer — retrying automatically, no need to refresh',",
                "    network: 'Cannot reach the account service yet — it is retried every few seconds'",
                '}'
            ].join('\n'),
            replace: [
                "    server: 'The account service did not answer — retrying automatically, no need to refresh',",
                "    network: 'Cannot reach the account service yet — it is retried every few seconds',",
                "    captcha: 'Please complete the human verification above first'",
                '}'
            ].join('\n')
        },
        {
            name: 'ui 对象增加 verify 节点',
            marker: "verify: element.querySelector('.js-account-verify'),",
            find: [
                "            submit: element.querySelector('.js-account-submit'),",
                "            submitLabel: element.querySelector('.js-account-submit-label'),"
            ].join('\n'),
            replace: [
                "            submit: element.querySelector('.js-account-submit'),",
                "            submitLabel: element.querySelector('.js-account-submit-label'),",
                "            verify: element.querySelector('.js-account-verify'),"
            ].join('\n')
        },
        {
            name: 'setupUi 创建 HumanVerify 实例',
            marker: 'this.verify = new HumanVerify(this.ui.verify, {',
            find: [
                '        // 菜单里那行「Account」：登出 + 显示当前昵称',
                "        this.ui.logout?.addEventListener('click', () => this.logout())",
                '',
                "        this.setMode('login')"
            ].join('\n'),
            replace: [
                '        // 菜单里那行「Account」：登出 + 显示当前昵称',
                "        this.ui.logout?.addEventListener('click', () => this.logout())",
                '',
                '        // 人机验证：登录 / 注册前先过这道（通行证绑动作，切换 tab 会自动换题）',
                '        if(this.ui.verify)',
                '        {',
                '            this.verify = new HumanVerify(this.ui.verify, {',
                '                action: this.mode,',
                "                language: 'en',",
                '                onVerified: () => this.setError(null)',
                '            })',
                '        }',
                '',
                "        this.setMode('login')"
            ].join('\n')
        },
        {
            name: 'setMode 同步验证动作',
            marker: 'this.verify?.setAction(this.mode)',
            find: [
                "        this.setStatus(this.mode === 'register'",
                "            ? 'Pick a username, then a password of 6 or more characters that is hard to guess. Write it down — there is no way to recover it.'",
                "            : 'Sign in to play online and keep your progress on every device.')",
                '',
                '        this.setError(null)',
                '    }'
            ].join('\n'),
            replace: [
                "        this.setStatus(this.mode === 'register'",
                "            ? 'Pick a username, then a password of 6 or more characters that is hard to guess. Write it down — there is no way to recover it.'",
                "            : 'Sign in to play online and keep your progress on every device.')",
                '',
                '        // 通行证绑定动作：换了 tab 就换题（首次调用时 action 相同，不会重复要题）',
                '        this.verify?.setAction(this.mode)',
                '',
                '        this.setError(null)',
                '    }'
            ].join('\n')
        },
        {
            name: 'submit 前置校验：没过人机验证不提交',
            marker: 'if(this.verify && !this.verify.isVerified())',
            find: [
                "        const path = this.mode === 'register' ? '/api/register' : '/api/login'",
                '',
                '        this.setBusy(true)'
            ].join('\n'),
            replace: [
                '        // 人机验证没过就不白跑一趟服务器',
                '        if(this.verify && !this.verify.isVerified())',
                '        {',
                '            this.setError(ERROR_TEXT.captcha)',
                '            this.verify.focus()',
                '            return',
                '        }',
                '',
                "        const path = this.mode === 'register' ? '/api/register' : '/api/login'",
                '',
                '        this.setBusy(true)'
            ].join('\n')
        },
        {
            name: 'submit 请求体带 verifyToken',
            marker: 'verifyToken: this.verify ? this.verify.getToken() : \'\'',
            find: '            result = await this.request(path, { body: { username, password } })',
            replace: [
                '            result = await this.request(path, {',
                "                body: { username, password, verifyToken: this.verify ? this.verify.getToken() : '' }",
                '            })'
            ].join('\n')
        },
        {
            name: 'submit 失败时按需重置人机验证',
            marker: "const keepVerify = [ 'username', 'password', 'match', 'sameAsUsername', 'weakPassword', 'registered', 'forbidden', 'locked', 'ip' ]",
            find: [
                '        if(!result.ok)',
                '        {',
                '            this.setError(ERROR_TEXT[result.error] || ERROR_TEXT.server, this.ui.username)',
                '',
                '            // 连不上 / 服务端报错：立刻重探一次，状态灯跟着变，恢复了自己会亮绿',
                "            if(result.error === 'network' || result.error === 'server')",
                '                this.probeService()',
                '',
                '            return',
                '        }'
            ].join('\n'),
            replace: [
                '        if(!result.ok)',
                '        {',
                "            const keepVerify = [ 'username', 'password', 'match', 'sameAsUsername', 'weakPassword', 'registered', 'forbidden', 'locked', 'ip' ]",
                '',
                '            this.setError(',
                '                ERROR_TEXT[result.error] || ERROR_TEXT.server,',
                "                result.error === 'captcha' ? null : this.ui.username",
                '            )',
                '',
                '            // 通行证被拒 / 已核销 / 过期 / 密码错 / 服务异常：重新过一遍人机验证；',
                '            // 输入格式之类的低级错误（keepVerify）不打扰用户',
                '            if(!keepVerify.includes(result.error))',
                '                this.verify?.reset()',
                '',
                '            // 连不上 / 服务端报错：立刻重探一次，状态灯跟着变，恢复了自己会亮绿',
                "            if(result.error === 'network' || result.error === 'server')",
                '                this.probeService()',
                '',
                '            return',
                '        }'
            ].join('\n')
        }
    ]
})

// ── 4. 账号样式（sources/style/account.styl）：验证组件的外边距 ──

patches.push({
    file: 'sources/style/account.styl',
    steps: [
        {
            name: '插入 .account-verify 间距样式',
            marker: '.account-verify',
            find: [
                '// 7：报错 —— 淡入 + 一次抖动 + 站点现成的警告三角',
                '.account-error'
            ].join('\n'),
            replace: [
                '// 6.5：人机验证挂载点（组件样式在 shared/human-verify/human-verify.css，这里只管间距）',
                '.account-verify',
                '    margin-bottom 0.9em',
                '',
                '// 7：报错 —— 淡入 + 一次抖动 + 站点现成的警告三角',
                '.account-error'
            ].join('\n')
        }
    ]
})

// ── 5. 旧版独立客户端副本（account-login/client/）：保持一致，不落后 ──

patches.push({
    file: 'account-login/client/account-markup.html',
    steps: [
        {
            name: '旧版登录卡插入 .js-account-verify 容器',
            marker: 'js-account-verify',
            find: '                    <div class="js-account-error account-error is-hidden"></div>',
            replace: [
                '                    <div class="js-account-verify account-verify"></div>',
                '',
                '                    <div class="js-account-error account-error is-hidden"></div>'
            ].join('\n')
        }
    ]
})

patches.push({
    file: 'account-login/client/Account.js',
    steps: [
        {
            name: 'import HumanVerify 组件与样式',
            marker: "import { HumanVerify } from '../../shared/human-verify/client.js'",
            find: "const TOKEN_KEY = 'accountToken'",
            replace: [
                "import { HumanVerify } from '../../shared/human-verify/client.js'",
                "import '../../shared/human-verify/human-verify.css'",
                '',
                "const TOKEN_KEY = 'accountToken'"
            ].join('\n')
        },
        {
            name: 'ERROR_TEXT 增加 captcha',
            marker: "captcha: 'Please complete the human verification above first'",
            find: [
                "    server: 'Account service is unavailable right now',",
                "    network: 'Cannot reach the server, check your connection'",
                '}'
            ].join('\n'),
            replace: [
                "    server: 'Account service is unavailable right now',",
                "    network: 'Cannot reach the server, check your connection',",
                "    captcha: 'Please complete the human verification above first'",
                '}'
            ].join('\n')
        },
        {
            name: 'ui 对象增加 verify 节点',
            marker: "verify: element.querySelector('.js-account-verify')",
            find: [
                "            error: element.querySelector('.js-account-error'),",
                "            submit: element.querySelector('.js-account-submit')",
                '        }'
            ].join('\n'),
            replace: [
                "            error: element.querySelector('.js-account-error'),",
                "            submit: element.querySelector('.js-account-submit'),",
                "            verify: element.querySelector('.js-account-verify')",
                '        }'
            ].join('\n')
        },
        {
            name: 'setupUi 创建 HumanVerify 实例',
            marker: 'this.verify = new HumanVerify(this.ui.verify, {',
            find: [
                "        this.ui.form.addEventListener('submit', (event) =>",
                '        {',
                '            event.preventDefault()',
                '            this.submit()',
                '        })',
                '',
                "        this.setMode('login')",
                '    }'
            ].join('\n'),
            replace: [
                "        this.ui.form.addEventListener('submit', (event) =>",
                '        {',
                '            event.preventDefault()',
                '            this.submit()',
                '        })',
                '',
                '        // 人机验证：登录 / 注册前先过这道',
                '        if(this.ui.verify)',
                '        {',
                '            this.verify = new HumanVerify(this.ui.verify, {',
                '                action: this.mode,',
                "                language: 'en',",
                '                onVerified: () => this.setError(null)',
                '            })',
                '        }',
                '',
                "        this.setMode('login')",
                '    }'
            ].join('\n')
        },
        {
            name: 'setMode 同步验证动作',
            marker: 'this.verify?.setAction(this.mode)',
            find: [
                "        this.setStatus(this.mode === 'register'",
                "            ? 'Pick a username, then a password of 6 or more characters that is hard to guess. Write it down — there is no way to recover it.'",
                "            : 'Sign in to play online and keep your progress on every device.')",
                '',
                '        this.setError(null)',
                '    }'
            ].join('\n'),
            replace: [
                "        this.setStatus(this.mode === 'register'",
                "            ? 'Pick a username, then a password of 6 or more characters that is hard to guess. Write it down — there is no way to recover it.'",
                "            : 'Sign in to play online and keep your progress on every device.')",
                '',
                '        // 通行证绑定动作：换了 tab 就换题',
                '        this.verify?.setAction(this.mode)',
                '',
                '        this.setError(null)',
                '    }'
            ].join('\n')
        },
        {
            name: 'submit：前置校验 + verifyToken + 按需重置',
            marker: 'verifyToken: this.verify ? this.verify.getToken()',
            find: [
                "        const path = this.mode === 'register' ? '/api/register' : '/api/login'",
                '',
                '        this.setBusy(true)',
                '        const result = await this.request(path, { body: { username, password } })',
                '        this.setBusy(false)',
                '',
                '        if(!result.ok)',
                '        {',
                '            this.setError(ERROR_TEXT[result.error] || ERROR_TEXT.server)',
                '',
                '            // 这个名字还没人注册，顺手把人引到"注册"那一栏',
                "            if(result.error === 'notRegistered' && this.mode === 'login')",
                '            {',
                "                this.setMode('register')",
                '                this.setError(ERROR_TEXT.notRegistered)',
                '            }',
                '',
                '            return',
                '        }'
            ].join('\n'),
            replace: [
                '        // 人机验证没过就不白跑一趟服务器',
                '        if(this.verify && !this.verify.isVerified())',
                '        {',
                '            this.setError(ERROR_TEXT.captcha)',
                '            this.verify.focus()',
                '            return',
                '        }',
                '',
                "        const path = this.mode === 'register' ? '/api/register' : '/api/login'",
                '',
                '        this.setBusy(true)',
                '        const result = await this.request(path, {',
                "            body: { username, password, verifyToken: this.verify ? this.verify.getToken() : '' }",
                '        })',
                '        this.setBusy(false)',
                '',
                '        if(!result.ok)',
                '        {',
                '            this.setError(ERROR_TEXT[result.error] || ERROR_TEXT.server)',
                '',
                "            const keepVerify = [ 'username', 'password', 'match', 'sameAsUsername', 'weakPassword', 'registered', 'notRegistered', 'wrongPassword', 'locked', 'ip' ]",
                '',
                '            if(!keepVerify.includes(result.error))',
                '                this.verify?.reset()',
                '',
                '            // 这个名字还没人注册，顺手把人引到"注册"那一栏',
                "            if(result.error === 'notRegistered' && this.mode === 'login')",
                '            {',
                "                this.setMode('register')",
                '                this.setError(ERROR_TEXT.notRegistered)',
                '            }',
                '',
                '            return',
                '        }'
            ].join('\n')
        }
    ]
})

patches.push({
    file: 'account-login/client/account.styl',
    steps: [
        {
            name: '插入 .account-verify 间距样式',
            marker: '.account-verify',
            find: [
                '    .account-error',
                '        margin-bottom 0.9em',
                '        color #ff87a2'
            ].join('\n'),
            replace: [
                '    .account-verify',
                '        margin-bottom 0.9em',
                '',
                '    .account-error',
                '        margin-bottom 0.9em',
                '        color #ff87a2'
            ].join('\n')
        }
    ]
})

// ── 6. .env.example：补充 HUMAN_VERIFY* 配置说明 ──

patches.push({
    file: '.env.example',
    steps: [
        {
            name: '补充 HUMAN_VERIFY 配置注释',
            marker: '# 人机验证（Human Verify）',
            find: 'ACCOUNT_URL=http://localhost:3000',
            replace: [
                'ACCOUNT_URL=http://localhost:3000',
                '',
                '# 人机验证（Human Verify）：登录 / 注册前先过点选文字或滑动拼图（/api/verify/challenge -> /api/verify/answer）',
                '# 设成 off 关闭校验（本地调试 / 自动化测试用）；默认开启',
                '# HUMAN_VERIFY=off',
                '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线 / rotate 旋转摆正 / input 字符输入',
                '# HUMAN_VERIFY_TYPES=click,slider',
                '# 测试模式：答案随题目下发，仅限自动化测试，线上切勿开启',
                '# HUMAN_VERIFY_TEST_MODE=1'
            ].join('\n')
        }
    ]
})

// ── 7. 既有测试：直接调登录 / 注册的，关掉人机验证（HUMAN_VERIFY=off） ──

for(const testFile of [ 'tests/points-api.test.mjs', 'tests/car-factory-api.test.mjs' ])
{
    patches.push({
        file: testFile,
        steps: [
            {
                name: '测试环境关闭人机验证',
                marker: "HUMAN_VERIFY: 'off'",
                find: [
                    "            MULTIPLAYER_INTERNAL_SECRET: 'test-secret',",
                    "            MULTIPLAYER_INTERNAL_URL: 'http://127.0.0.1:1',",
                    '        },'
                ].join('\n'),
                replace: [
                    "            MULTIPLAYER_INTERNAL_SECRET: 'test-secret',",
                    "            MULTIPLAYER_INTERNAL_URL: 'http://127.0.0.1:1',",
                    '            // 这些测试直接调登录 / 注册，不走人机验证（人机验证有单独的集成测试）',
                    "            HUMAN_VERIFY: 'off',",
                    '        },'
                ].join('\n')
            }
        ]
    })
}

// ── 8. 升级已有补丁：旧版只认 click / slider / pow 或五种 / 六种，升级后支持 input（七种）；发题 429 带 retryAfter ──

patches.push({
    file: 'account-login/server/account-server.js',
    steps: [
        {
            name: '升级：HUMAN_VERIFY_TYPES 支持 shape / trace',
            marker: "[ 'click', 'slider', 'pow', 'shape', 'trace'",
            find: "    .filter((type) => [ 'click', 'slider', 'pow' ].includes(type))",
            replace: "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace' ].includes(type))"
        },
        {
            name: '升级：发题 429 带上 retryAfter（锁禁时客户端知道等多久）',
            marker: "{ error: result.error || 'rate', retryAfter: result.retryAfter }",
            find: "        return sendJson(response, 429, { error: result.error || 'rate' })",
            replace: "        return sendJson(response, 429, { error: result.error || 'rate', retryAfter: result.retryAfter })"
        },
        {
            name: '升级：HUMAN_VERIFY_TYPES 配置注释补充新题型',
            marker: 'HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace',
            find: '//   HUMAN_VERIFY_TYPES=click,slider,pow  出题类型（默认 click,slider；pow 是无感工作量证明）',
            replace: '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace  出题类型（默认 click,slider；pow 是无感工作量证明）'
        },
        {
            name: '升级：HUMAN_VERIFY_TYPES 支持 rotate',
            marker: "[ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate'",
            find: "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace' ].includes(type))",
            replace: "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate' ].includes(type))"
        },
        {
            name: '升级：HUMAN_VERIFY_TYPES 配置注释补充 rotate',
            marker: 'HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate',
            find: '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace  出题类型（默认 click,slider；pow 是无感工作量证明）',
            replace: '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate  出题类型（默认 click,slider；pow 是无感工作量证明）'
        },
        {
            name: '升级：HUMAN_VERIFY_TYPES 支持 input',
            marker: "[ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate', 'input' ].includes(type)",
            find: "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate' ].includes(type))",
            replace: "    .filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate', 'input' ].includes(type))"
        },
        {
            name: '升级：HUMAN_VERIFY_TYPES 配置注释补充 input',
            marker: 'HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate,input',
            find: '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate  出题类型（默认 click,slider；pow 是无感工作量证明）',
            replace: '//   HUMAN_VERIFY_TYPES=click,slider,pow,shape,trace,rotate,input  出题类型（默认 click,slider；pow 是无感工作量证明）'
        }
    ]
})

patches.push({
    file: '.env.example',
    steps: [
        {
            name: '升级：.env.example 题型说明补充 shape / trace',
            marker: 'shape 图形找同 / trace 轨迹描线',
            find: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感，适合当减速带）',
            replace: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线'
        },
        {
            name: '升级：.env.example 题型说明补充 rotate',
            marker: 'rotate 旋转摆正',
            find: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线',
            replace: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线 / rotate 旋转摆正'
        },
        {
            name: '升级：.env.example 题型说明补充 input',
            marker: 'input 字符输入',
            find: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线 / rotate 旋转摆正',
            replace: '# 出题类型，逗号分隔：click 点选文字 / slider 滑动拼图 / pow 工作量证明（无感）/ shape 图形找同 / trace 轨迹描线 / rotate 旋转摆正 / input 字符输入'
        }
    ]
})

// ———— 执行 ————

function copyRuntime()
{
    const results = []

    if(!fs.existsSync(sourceDir))
        throw new Error(`找不到 human-verify 目录：${sourceDir}`)

    const destDir = path.join(targetDir, 'shared', 'human-verify')

    for(const name of runtimeFiles)
    {
        const from = path.join(sourceDir, name)

        if(!fs.existsSync(from))
            continue

        const to = path.join(destDir, name)
        const same = fs.existsSync(to) && fs.readFileSync(from).equals(fs.readFileSync(to))

        if(!same && !dryRun)
        {
            fs.mkdirSync(destDir, { recursive: true })
            fs.copyFileSync(from, to)
        }

        results.push({ changed: !same, file: path.relative(targetDir, to).replace(/\\/g, '/') })
    }

    // 集成测试复制到 tests/human-verify-api.test.mjs（生成物，直接覆盖）
    const testFrom = path.join(sourceDir, 'tests', 'folio-integration.test.mjs')

    if(fs.existsSync(testFrom))
    {
        const testTo = path.join(targetDir, 'tests', 'human-verify-api.test.mjs')
        const same = fs.existsSync(testTo) && fs.readFileSync(testFrom).equals(fs.readFileSync(testTo))

        if(!same && !dryRun)
        {
            fs.mkdirSync(path.dirname(testTo), { recursive: true })
            fs.copyFileSync(testFrom, testTo)
        }

        results.push({ changed: !same, file: path.relative(targetDir, testTo).replace(/\\/g, '/') })
    }

    return results
}

function runPatches()
{
    const results = []

    for(const patch of patches)
    {
        const file = path.join(targetDir, patch.file)

        if(!fs.existsSync(file))
        {
            results.push({ file: patch.file, error: '文件不存在' })
            continue
        }

        const { text, crlf } = readText(file)
        let next = text
        const applied = []
        const skipped = []

        try
        {
            for(const step of patch.steps)
            {
                const outcome = replaceOnce(next, step)

                if(outcome.changed)
                {
                    next = outcome.text
                    applied.push(step.name)
                }
                else
                {
                    skipped.push(step.name)
                }
            }
        }
        catch(error)
        {
            // 任何一个步骤失败就整个文件都不改，避免改一半
            results.push({ file: patch.file, error: error.message })
            continue
        }

        if(applied.length && !dryRun)
        {
            backupFile(patch.file)
            writeText(file, next, crlf)
        }

        results.push({ file: patch.file, applied, skipped })
    }

    return results
}

function main()
{
    console.log(`目标目录：${targetDir}${dryRun ? '（--dry-run，只看不写）' : ''}`)

    if(!fs.existsSync(targetDir))
    {
        console.error(`目录不存在：${targetDir}`)
        process.exit(1)
    }

    const copies = copyRuntime()
    const patched = runPatches()
    let failed = 0

    console.log('\n—— 复制模块 ——')

    for(const item of copies)
    {
        const label = item.changed ? (dryRun ? '将复制' : '已复制') : '已是最新'
        console.log(`  ${label}  ${item.file}`)
    }

    console.log('\n—— 打补丁 ——')

    for(const item of patched)
    {
        if(item.error)
        {
            failed += 1
            console.error(`  ✗ ${item.file}：${item.error}`)
            continue
        }

        const label = item.applied.length ? `${dryRun ? '将修改' : '已修改'} ${item.applied.length} 处` : '无需修改'
        console.log(`  ✓ ${item.file}（${label}）`)

        for(const name of item.applied)
            console.log(`      · ${name}`)

        for(const name of item.skipped)
            console.log(`      - 已存在，跳过：${name}`)
    }

    console.log('\n—— 完成 ——')

    if(failed)
    {
        console.error(`有 ${failed} 个文件补丁失败，请检查上面的报错（目标项目可能被改过，或版本不匹配）`)
        process.exit(1)
    }

    console.log('下一步：')
    console.log('  1. 在 FOLIO 项目里跑测试：npm test')
    console.log('  2. 启动：npm run dev / npm start（账号服务 + 多人服务 + 游戏）')
    console.log('  3. 需要临时关闭人机验证时，在 .env 里加 HUMAN_VERIFY=off')
    console.log('  4. 被修改的原始文件备份在 human-verify-backup/（确认没问题后可删）')
}

main()

