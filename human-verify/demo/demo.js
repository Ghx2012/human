// ———— 人机验证 Demo 页面脚本 ————
//
// 演示 HumanVerify 组件的完整流程：
//   换题型 / 换动作 / 换语言 / 自动作答（仅 demo 的 testAnswer 模式可用）/ 模拟业务提交核销通行证
import { HumanVerify } from './client.js'

const $ = (selector) => document.querySelector(selector)

const ui = {
    mount: $('#verify-mount'),
    action: $('#action'),
    type: $('#type'),
    language: $('#language'),
    rebuild: $('#rebuild'),
    autofill: $('#autofill'),
    submit: $('#submit'),
    reset: $('#reset-token'),
    state: $('#state-badge'),
    token: $('#token-value'),
    submitResult: $('#submit-result'),
    debug: $('#debug-json'),
    log: $('#log-list')
}

const ERROR_TEXT = {
    captcha: '缺少有效的人机验证通行证',
    action: '通行证与当前动作不匹配（通行证绑定动作，login / register 不能串用）',
    ip: '通行证与当前 IP 不匹配',
    expired: '通行证已过期',
    missing: '通行证不存在或已被核销'
}

let verify = null

function log(message, kind = 'info')
{
    const line = document.createElement('li')
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false })

    line.className = `log-item is-${kind}`
    line.textContent = `[${time}] ${message}`
    ui.log.prepend(line)

    while(ui.log.children.length > 60)
        ui.log.lastElementChild.remove()
}

function setStateBadge(state)
{
    ui.state.textContent = state
    ui.state.dataset.state = state
}

function updateTokenView()
{
    const token = verify ? verify.getToken() : ''

    ui.token.textContent = token || '（尚未通过验证 / 已过期）'
    ui.token.title = token
}

function build()
{
    if(verify)
    {
        verify.destroy()
        verify = null
    }

    const action = ui.action.value
    const type = ui.type.value
    const language = ui.language.value
    const challengeUrl = type === 'random'
        ? '/api/verify/challenge'
        : `/api/verify/challenge?type=${encodeURIComponent(type)}`

    setStateBadge('loading')
    updateTokenView()
    ui.debug.textContent = '—'
    ui.submitResult.textContent = ''
    ui.submitResult.dataset.kind = ''

    verify = new HumanVerify(ui.mount, {
        action,
        language,
        challengeUrl,
        onStateChange(state, instance)
        {
            setStateBadge(state)
            updateTokenView()

            if(state === 'challenge' && instance.challenge)
            {
                const challenge = instance.challenge
                const summary = {
                    type: challenge.type,
                    action: challenge.action,
                    expiresIn: challenge.expiresIn
                }

                if(challenge.testAnswer)
                    summary.testAnswer = challenge.testAnswer

                ui.debug.textContent = JSON.stringify(summary, null, 2)
                log(`收到题目：${challenge.type}（action=${challenge.action}）`, 'info')
            }
            else if(state === 'verified')
            {
                log('验证通过，拿到一次性通行证 token', 'ok')
                updateTokenView()
            }
            else if(state === 'error')
            {
                log('验证失败 / 题目作废，可重试或点右上角换题', 'warn')
            }
        }
    })

    log(`已创建组件：题型=${type}，action=${action}，language=${language}`, 'info')
}

// —— 自动作答（演示用）：用服务端下发的 testAnswer 走一遍真实的交卷接口 ——
ui.autofill.addEventListener('click', async () =>
{
    if(!verify || verify.state !== 'challenge' || !verify.challenge)
    {
        log('当前没有可作答的题目', 'warn')
        return
    }

    const challenge = verify.challenge
    const testAnswer = challenge.testAnswer

    if(!testAnswer)
    {
        log('服务端未下发测试答案（HV_DEMO_DEBUG=0），请手动完成验证', 'warn')
        return
    }

    // 服务端有“交卷太快算错”的保护：等过最短耗时再交卷
    const MIN_SOLVE = { click: 420, slider: 320, shape: 520, trace: 480, rotate: 460, input: 340, pow: 60 }
    const minSolve = MIN_SOLVE[challenge.type] || 60
    const elapsed = performance.now() - verify.challengeAt
    const wait = Math.max(0, minSolve - elapsed) + 30

    ui.autofill.disabled = true
    log(`自动作答：等待 ${Math.ceil(wait)}ms 后提交标准答案`, 'info')
    await new Promise((resolve) => setTimeout(resolve, wait))
    ui.autofill.disabled = false

    if(!verify || verify.state !== 'challenge' || verify.challenge !== challenge)
        return

    await verify.submitAnswer(testAnswer.answer, testAnswer.behavior)
})

// —— 模拟业务提交：把 token 交给“登录接口”核销 ——
ui.submit.addEventListener('click', async () =>
{
    const action = ui.action.value
    const verifyToken = verify ? verify.getToken() : ''

    try
    {
        const response = await fetch('/api/demo/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, verifyToken })
        })
        const data = await response.json()

        if(data.ok)
        {
            ui.submitResult.textContent = `✅ ${data.message}`
            ui.submitResult.dataset.kind = 'ok'
            log(`模拟 ${action} 提交成功：${data.message}`, 'ok')

            // 通行证已核销，业务完成后要重新验证
            if(verify)
                verify.reset()
        }
        else
        {
            const reason = ERROR_TEXT[data.error] || data.error

            ui.submitResult.textContent = `❌ 被拒绝：${reason}`
            ui.submitResult.dataset.kind = 'fail'
            log(`模拟 ${action} 提交被拒绝：${data.error}`, 'warn')
        }
    }
    catch
    {
        ui.submitResult.textContent = '❌ 请求失败，请确认 demo 服务仍在运行'
        ui.submitResult.dataset.kind = 'fail'
    }

    updateTokenView()
})

ui.action.addEventListener('change', () =>
{
    if(!verify)
        return

    verify.setAction(ui.action.value)
    log(`切换验证动作：${ui.action.value}（通行证绑定动作，会重新取题）`, 'info')
})

ui.type.addEventListener('change', build)
ui.language.addEventListener('change', build)
ui.rebuild.addEventListener('click', build)

ui.reset.addEventListener('click', () =>
{
    if(!verify)
        return

    verify.reset()
    log('手动重置验证，重新取题', 'info')
})

build()
