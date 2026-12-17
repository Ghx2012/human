// 人机验证引擎单元测试（Node 内置 test runner，无额外依赖）
//
// 覆盖：
//   - 三种题型（click 点选文字 / slider 滑动拼图 / pow 工作量证明）的出题与判分
//   - 客户端纯 JS SHA-256 与服务端 node:crypto 结果一致
//   - 一次性通行证：绑动作、绑 IP、过期、只能核销一次
//   - 失败次数、题目过期、发题限流
//
// 运行：在工作区或 FOLIO 的 shared/human-verify 下 node --test tests/server.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
    createHumanVerify,
    STROKE_GLYPHS,
    encodePng,
    hasLeadingZeroBits,
    powDigest,
    checkSliderMoves
} from '../server.js'
import {
    sha256Hex,
    hasLeadingZeroBits as clientHasLeadingZeroBits
} from '../client.js'

// 假时钟：整套单测不用真的等 350ms / 2 分钟
function setup(overrides = {})
{
    let now = 1_000_000
    const hv = createHumanVerify({
        debugAnswers: true,
        clock: () => now,
        ...overrides
    })

    return {
        hv,
        advance: (ms) => { now += ms }
    }
}

// 交卷：不传 answer / behavior 时用测试模式下发的标准答案（传 null 表示故意交空卷）
function submit(hv, challenge, { ip = '', answer, behavior } = {})
{
    return hv.verifyAnswer({
        id: challenge.id,
        ip,
        answer: answer === undefined ? challenge.testAnswer.answer : answer,
        behavior: behavior === undefined ? challenge.testAnswer.behavior : behavior
    })
}

const CLICK_OPTIONS = { types: [ 'click' ], minSolveMs: { click: 0 } }
const SLIDER_OPTIONS = { types: [ 'slider' ], minSolveMs: { slider: 0 } }

// ———— 纯函数 ————

test('客户端纯 JS sha256Hex 与 node:crypto 完全一致', () =>
{
    const samples = [
        '',
        'abc',
        'hello world',
        '中文测试',
        'a'.repeat(55),
        'a'.repeat(56),
        'a'.repeat(64),
        `${'f'.repeat(32)}:123456`
    ]

    for(const sample of samples)
    {
        const expected = createHash('sha256').update(sample).digest('hex')

        assert.equal(sha256Hex(sample), expected)
    }
})

test('前导零位数判断：服务端与客户端的 hasLeadingZeroBits 一致', () =>
{
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x00, 0x00 ]), 16), true)
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x00, 0x0F ]), 12), true)
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x00, 0x0F ]), 13), false)
    // 0x40 = 0100 0000：前 1 位是 0，前 2 位不是全 0
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x40 ]), 1), true)
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x40 ]), 2), false)
    // 0x80 = 1000 0000：第 1 位就是 1
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0x80 ]), 1), false)
    assert.equal(hasLeadingZeroBits(Buffer.from([ 0xFF ]), 0), true)

    const digest = powDigest('challenge-abc', 42)
    const expected = createHash('sha256').update('challenge-abc:42').digest()

    assert.deepEqual(digest, expected)

    for(let bits = 0; bits <= 32; bits++)
        assert.equal(clientHasLeadingZeroBits(digest, bits), hasLeadingZeroBits(digest, bits))
})

test('encodePng 产出合法 PNG（签名、IHDR 尺寸、IEND 结尾）', () =>
{
    const width = 3
    const height = 2
    const pixels = new Uint8ClampedArray(width * height * 4).fill(180)
    const png = encodePng(width, height, pixels)

    assert.deepEqual([ ...png.subarray(0, 8) ], [ 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A ])
    assert.equal(png.readUInt32BE(16), width)
    assert.equal(png.readUInt32BE(20), height)
    assert.equal(png.subarray(-8, -4).toString('ascii'), 'IEND')
})

test('checkSliderMoves：真人轨迹通过，瞬移 / 时间倒流 / 只有两点等异常轨迹拒绝', () =>
{
    const config = { slider: { minDragMs: 120, minSamples: 4 } }
    const finalX = 140
    const human = [
        [ 0, 0 ],
        [ 40, 40 ],
        [ 80, 90 ],
        [ 130, 120 ],
        [ 160, 140 ]
    ]

    assert.equal(checkSliderMoves({ moves: human }, finalX, config), true)
    // 对象形式 { t, x } 同样支持
    assert.equal(checkSliderMoves({ moves: human.map(([ t, x ]) => ({ t, x })) }, finalX, config), true)

    // 样本太少
    assert.equal(checkSliderMoves({ moves: [ [ 0, 0 ], [ 160, finalX ] ] }, finalX, config), false)
    // 时间倒流
    assert.equal(checkSliderMoves({ moves: [ [ 0, 0 ], [ 80, 40 ], [ 60, 90 ], [ 160, finalX ] ] }, finalX, config), false)
    // 拖得太快（总时长 < minDragMs）
    assert.equal(checkSliderMoves({ moves: [ [ 0, 0 ], [ 10, 40 ], [ 20, 90 ], [ 100, finalX ] ] }, finalX, config), false)
    // 起点不在最左边
    assert.equal(checkSliderMoves({ moves: [ [ 0, 50 ], [ 40, 60 ], [ 80, 90 ], [ 160, finalX ] ] }, finalX, config), false)
    // 终点和答案对不上
    assert.equal(checkSliderMoves({ moves: human }, 100, config), false)
    // 只有两个不同位置（起点 + 终点凑数）
    assert.equal(checkSliderMoves({ moves: [ [ 0, 0 ], [ 30, finalX ], [ 60, finalX ], [ 160, finalX ] ] }, finalX, config), false)
    // 没有经过中间路段（采样都在终点附近）
    assert.equal(checkSliderMoves({ moves: [ [ 0, 0 ], [ 20, 200 ], [ 40, 206 ], [ 160, 200 ] ] }, 200, config), false)
    // behavior 不是对象
    assert.equal(checkSliderMoves(null, finalX, config), false)
})

// ———— 默认配置 ————

test('默认配置：题型为 click,slider；不下发测试答案；非法题型被过滤', () =>
{
    const hv = createHumanVerify()

    assert.deepEqual(hv.options.types, [ 'click', 'slider' ])
    assert.equal(hv.options.debugAnswers, false)
    assert.equal(hv.options.maxAttempts, 3)

    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.ok([ 'click', 'slider' ].includes(challenge.type))
    assert.equal('testAnswer' in challenge, false)
    hv.dispose()

    const filtered = createHumanVerify({ types: [ 'nope', 'pow', 'pow' ] })

    assert.deepEqual(filtered.options.types, [ 'pow' ])
    filtered.dispose()

    // 一个合法题型都没有时退回 click，避免发不出题
    const fallback = createHumanVerify({ types: [ 'nope' ] })

    assert.deepEqual(fallback.options.types, [ 'click' ])
    fallback.dispose()
})

// ———— click 点选文字 ————

test('click 题目：只下发笔画 SVG 与要点的字，不泄露坐标', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const { ok, challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(ok, true)
    assert.equal(challenge.type, 'click')
    assert.equal(challenge.action, 'login')
    assert.equal(challenge.expiresIn, 120)
    assert.equal(challenge.width, 360)
    assert.equal(challenge.height, 200)
    assert.equal(typeof challenge.id, 'string')

    // 字是画出来的笔画，不是 <text>，脚本读 DOM 拿不到答案
    assert.ok(challenge.svg.startsWith('<svg'))
    assert.ok(challenge.svg.endsWith('</svg>'))
    assert.ok(challenge.svg.includes('<path'))
    assert.equal(challenge.svg.includes('<text'), false)

    assert.equal(challenge.order.length, 3)
    assert.equal(challenge.count, 3)

    for(const char of challenge.order)
        assert.ok(Object.hasOwn(STROKE_GLYPHS, char))

    assert.equal('targets' in challenge, false)
    assert.equal('secret' in challenge, false)

    hv.dispose()
})

test('click 题目：按顺序点中且有点击间隔 → 发一次性通行证', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })
    const result = submit(hv, challenge, { ip: '1.1.1.1' })

    assert.equal(result.ok, true)
    assert.equal(typeof result.token, 'string')
    assert.ok(result.token.length >= 24)
    assert.equal(result.expiresIn, 300)
    // 题目通过即删除，通行证进内存
    assert.equal(hv.size().challenges, 0)
    assert.equal(hv.size().passes, 1)

    hv.dispose()
})

test('click 题目：点错顺序 / 点得太快 / 点的次数不对都算错', () =>
{
    const { hv } = setup(CLICK_OPTIONS)

    // 顺序点反（目标之间至少隔 minGap=64 > hitRadius=32）
    const reversed = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const reversedPoints = reversed.testAnswer.answer.points.map((point) => ({ ...point })).reverse()
    const wrongOrder = submit(hv, reversed, { ip: '1.1.1.1', answer: { points: reversedPoints } })

    assert.equal(wrongOrder.ok, false)
    assert.equal(wrongOrder.error, 'failed')
    assert.equal(wrongOrder.attemptsLeft, 2)

    // 位置对，但三个点几乎同时（跨度 < minClickSpreadMs=70）
    const instant = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const instantPoints = instant.testAnswer.answer.points.map((point) => ({ x: point.x, y: point.y, t: 100 }))
    const tooFast = submit(hv, instant, { ip: '1.1.1.1', answer: { points: instantPoints } })

    assert.equal(tooFast.ok, false)

    // 只点了两次
    const missing = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const partial = submit(hv, missing, {
        ip: '1.1.1.1',
        answer: { points: missing.testAnswer.answer.points.slice(0, 2) }
    })

    assert.equal(partial.ok, false)

    hv.dispose()
})

test('click 题目：交卷太快（< minSolveMs）先扣次数，等够时间还能再交', () =>
{
    const { hv, advance } = setup({ types: [ 'click' ] })
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    const fast = submit(hv, challenge, { ip: '1.1.1.1' })

    assert.equal(fast.ok, false)
    assert.equal(fast.error, 'failed')
    assert.equal(fast.attemptsLeft, 2)

    advance(400)

    const slow = submit(hv, challenge, { ip: '1.1.1.1' })

    assert.equal(slow.ok, true)

    hv.dispose()
})

test('click 题目：三次机会用完题目作废，再交卷返回 expired', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    const first = submit(hv, challenge, { ip: '1.1.1.1', answer: null })

    assert.deepEqual(first, { ok: false, error: 'failed', attemptsLeft: 2 })

    const second = submit(hv, challenge, { ip: '1.1.1.1', answer: null })

    assert.equal(second.attemptsLeft, 1)

    const third = submit(hv, challenge, { ip: '1.1.1.1', answer: null })

    assert.equal(third.attemptsLeft, 0)
    assert.equal(hv.size().challenges, 0)

    // 题目已被删除：哪怕答案对了也只能重开一道
    const gone = submit(hv, challenge, { ip: '1.1.1.1' })

    assert.deepEqual(gone, { ok: false, error: 'expired' })

    hv.dispose()
})

test('click 题目：过期作废；换 IP 作答按错误处理', () =>
{
    const { hv, advance } = setup(CLICK_OPTIONS)

    const expiredChallenge = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge

    advance(120_001)

    assert.deepEqual(submit(hv, expiredChallenge, { ip: '1.1.1.1' }), { ok: false, error: 'expired' })

    // 换个 IP 交卷：失败并扣次数，题目还给原 IP 留着
    const boundChallenge = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const stranger = submit(hv, boundChallenge, { ip: '2.2.2.2' })

    assert.equal(stranger.ok, false)
    assert.equal(stranger.attemptsLeft, 2)

    const owner = submit(hv, boundChallenge, { ip: '1.1.1.1' })

    assert.equal(owner.ok, true)

    hv.dispose()
})

test('发题限流：同一 IP 超过窗口上限返回 rate，别的 IP 不受影响', () =>
{
    const { hv, advance } = setup({
        types: [ 'click' ],
        minSolveMs: { click: 0 },
        challengeRateLimit: { windowMs: 60_000, max: 2 }
    })

    assert.equal(hv.issueChallenge({ ip: '1.1.1.1' }).ok, true)
    assert.equal(hv.issueChallenge({ ip: '1.1.1.1' }).ok, true)
    assert.deepEqual(hv.issueChallenge({ ip: '1.1.1.1' }), { ok: false, error: 'rate' })

    assert.equal(hv.issueChallenge({ ip: '2.2.2.2' }).ok, true)

    advance(60_001)

    assert.equal(hv.issueChallenge({ ip: '1.1.1.1' }).ok, true)

    hv.dispose()
})

// ———— slider 滑动拼图 ————

test('slider 题目：背景与拼图块是 PNG data URL，公共字段不泄露缺口横坐标', () =>
{
    const { hv } = setup(SLIDER_OPTIONS)
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(challenge.type, 'slider')
    assert.equal(challenge.width, 320)
    assert.equal(challenge.height, 160)
    assert.ok(challenge.background.startsWith('data:image/png;base64,'))
    assert.ok(challenge.piece.image.startsWith('data:image/png;base64,'))

    // PNG 文件签名的 base64 固定以 iVBORw0KGgo 开头
    const prefix = 'data:image/png;base64,'.length

    assert.ok(challenge.background.slice(prefix).startsWith('iVBORw0KGgo'))
    assert.ok(challenge.piece.image.slice(prefix).startsWith('iVBORw0KGgo'))

    assert.ok(challenge.piece.width > 46)
    assert.ok(challenge.piece.height > 46)
    assert.ok(challenge.piece.padLeft >= 2)
    assert.ok(challenge.piece.padTop >= 2)
    assert.ok(challenge.holeY >= 14 && challenge.holeY <= 160 - 46 - 14)
    assert.ok(challenge.maxX > 100)

    // 关键：缺口位置 holeX 只存在服务端内存里
    assert.equal('holeX' in challenge, false)
    assert.equal('holeX' in challenge.piece, false)
    assert.equal('secret' in challenge, false)

    hv.dispose()
})

test('slider 题目：位置对 + 轨迹像人 → 通过；位置偏差 / 瞬移 / 拖太快 → 失败', () =>
{
    const { hv } = setup(SLIDER_OPTIONS)

    // 正确位置 + 测试轨迹
    const good = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const passed = submit(hv, good, { ip: '1.1.1.1' })

    assert.equal(passed.ok, true)

    // 位置偏了 10px（容差只有 5px）
    const off = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const offX = off.testAnswer.answer.x
    const wrongPos = submit(hv, off, {
        ip: '1.1.1.1',
        answer: { x: offX + 10 },
        behavior: off.testAnswer.behavior
    })

    assert.equal(wrongPos.ok, false)
    assert.equal(wrongPos.attemptsLeft, 2)

    // 位置对，但轨迹是"起点 + 终点"两点凑数
    const jump = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const jumpX = jump.testAnswer.answer.x
    const jumped = submit(hv, jump, {
        ip: '1.1.1.1',
        answer: { x: jumpX },
        behavior: { moves: [ [ 0, 0 ], [ 10, jumpX ], [ 20, jumpX ], [ 120, jumpX ] ] }
    })

    assert.equal(jumped.ok, false)

    // 位置对、有中间点，但总耗时 < minDragMs（120ms）
    const rush = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const rushX = rush.testAnswer.answer.x
    const rushed = submit(hv, rush, {
        ip: '1.1.1.1',
        answer: { x: rushX },
        behavior: { moves: [ [ 0, 0 ], [ 20, 20 ], [ 40, Math.round(rushX / 2) ], [ 80, rushX ] ] }
    })

    assert.equal(rushed.ok, false)

    hv.dispose()
})

// ———— pow 工作量证明 ————

test('pow 题目：找对 nonce 通过，错误 nonce 失败', () =>
{
    const { hv } = setup({ types: [ 'pow' ], pow: { difficulty: 10 } })
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(challenge.type, 'pow')
    assert.match(challenge.challenge, /^[0-9a-f]{32}$/)
    assert.equal(challenge.difficulty, 10)

    const nonce = challenge.testAnswer.answer.nonce

    assert.equal(hasLeadingZeroBits(powDigest(challenge.challenge, nonce), 10), true)

    // 找一个明确不满足难度的 nonce（保证测试确定性）
    let wrongNonce = '0'

    for(let i = 0; i < 1000; i++)
    {
        if(!hasLeadingZeroBits(powDigest(challenge.challenge, String(i)), 10))
        {
            wrongNonce = String(i)
            break
        }
    }

    const wrong = submit(hv, challenge, { ip: '1.1.1.1', answer: { nonce: wrongNonce } })

    assert.equal(wrong.ok, false)
    assert.equal(wrong.error, 'failed')
    assert.equal(wrong.attemptsLeft, 2)

    // 同一道题还能再交，对了就过
    const right = submit(hv, challenge, { ip: '1.1.1.1', answer: { nonce } })

    assert.equal(right.ok, true)

    hv.dispose()
})

test('pow 题目：difficulty=0 时任意非空 nonce 通过；空串 / 超长 / 非字符串数字被拒', () =>
{
    const { hv } = setup({ types: [ 'pow' ], pow: { difficulty: 0 } })
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(submit(hv, challenge, { ip: '1.1.1.1', answer: { nonce: '' } }).ok, false)
    assert.equal(submit(hv, challenge, { ip: '1.1.1.1', answer: { nonce: 'x'.repeat(65) } }).ok, false)
    assert.equal(submit(hv, challenge, { ip: '1.1.1.1', answer: { nonce: {} } }).ok, false)

    // 上面三次错误已经把题目作废了，重新发一道
    assert.deepEqual(submit(hv, challenge, { ip: '1.1.1.1' }), { ok: false, error: 'expired' })

    // 数字 5 按 '5' 处理：通过
    const fresh = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const numeric = submit(hv, fresh, { ip: '1.1.1.1', answer: { nonce: 5 } })

    assert.equal(numeric.ok, true)

    hv.dispose()
})

// ———— 一次性通行证 ————

test('通行证：绑定动作与 IP，核对不消耗，核销只能一次', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })
    const { token } = submit(hv, challenge, { ip: '1.1.1.1' })

    // 动作不匹配
    assert.deepEqual(hv.peekPass(token, { action: 'register', ip: '1.1.1.1' }), { ok: false, error: 'action' })
    // IP 不匹配
    assert.deepEqual(hv.peekPass(token, { action: 'login', ip: '2.2.2.2' }), { ok: false, error: 'ip' })

    // 核对失败不会消耗：换回正确动作 + IP 依然可用
    const peeked = hv.peekPass(token, { action: 'login', ip: '1.1.1.1' })

    assert.equal(peeked.ok, true)
    // peek 不消耗，可以反复 peek
    assert.equal(hv.peekPass(token, { action: 'login', ip: '1.1.1.1' }).ok, true)

    assert.equal(hv.consumePass(peeked.record), true)
    assert.equal(hv.consumePass(peeked.record), false)
    assert.deepEqual(hv.peekPass(token, { action: 'login', ip: '1.1.1.1' }), { ok: false, error: 'missing' })

    hv.dispose()
})

test('通行证：过期后失效；usePass 一步核对并核销；乱填的 token 一律 missing', () =>
{
    const { hv, advance } = setup(CLICK_OPTIONS)
    const first = submit(hv, hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge, { ip: '1.1.1.1' })
    const second = submit(hv, hv.issueChallenge({ action: 'register', ip: '1.1.1.1' }).challenge, { ip: '1.1.1.1' })

    assert.deepEqual(hv.usePass(first.token, { action: 'login', ip: '1.1.1.1' }), { ok: true })
    assert.deepEqual(hv.usePass(first.token, { action: 'login', ip: '1.1.1.1' }), { ok: false, error: 'missing' })

    advance(300_001)

    assert.deepEqual(hv.peekPass(second.token, { action: 'register', ip: '1.1.1.1' }), { ok: false, error: 'expired' })
    assert.deepEqual(hv.peekPass(second.token, { action: 'register', ip: '1.1.1.1' }), { ok: false, error: 'missing' })

    assert.equal(hv.peekPass('', { action: 'login', ip: '1.1.1.1' }).ok, false)
    assert.equal(hv.peekPass('not-a-token', { action: 'login', ip: '1.1.1.1' }).ok, false)
    assert.equal(hv.consumePass('not-a-token'), false)

    hv.dispose()
})
