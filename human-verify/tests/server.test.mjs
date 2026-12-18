// 人机验证引擎单元测试（Node 内置 test runner，无额外依赖）
//
// 覆盖：
//   - 七种题型（click 点选文字 / slider 滑动拼图 / pow 工作量证明 / shape 图形找同 / trace 轨迹描线 / rotate 旋转摆正 / input 字符输入）的出题与判分
//   - 客户端纯 JS SHA-256 与服务端 node:crypto 结果一致
//   - 一次性通行证：绑动作、绑 IP、过期、只能核销一次；带题型 / 风险分等元数据
//   - 行为遥测风险评分（webdriver / 非可信事件 / 零指针移动 / 耗时失真 / 键盘豁免）
//   - IP 自适应加难（一级 / 二级）与临时锁禁
//   - 失败次数、题目过期、发题限流、更严的 click / slider / rotate / input 行为校验、内存上限
//
// 运行：在工作区或 FOLIO 的 shared/human-verify 下 node --test tests/server.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
    createHumanVerify,
    STROKE_GLYPHS,
    INPUT_GLYPH_5X7,
    encodePng,
    hasLeadingZeroBits,
    powDigest,
    checkSliderMoves,
    checkRotateMoves,
    checkInputMoves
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
const ROTATE_OPTIONS = { types: [ 'rotate' ], minSolveMs: { rotate: 0 } }
const INPUT_OPTIONS = { types: [ 'input' ], minSolveMs: { input: 0 } }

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

test('click 题目：坐标与时间必须是数字，字符串 / null / 非对象点都被拒', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const ip = '1.1.1.1'

    // 坐标写成字符串（旧实现会被 Number() 放宽接受）
    const stringy = hv.issueChallenge({ action: 'login', ip }).challenge
    const stringPoints = stringy.testAnswer.answer.points.map((point) => ({
        x: String(point.x),
        y: String(point.y),
        t: String(point.t)
    }))
    const asStrings = submit(hv, stringy, { ip, answer: { points: stringPoints } })

    assert.equal(asStrings.ok, false)
    assert.equal(asStrings.attemptsLeft, 2)

    // null 坐标（旧实现 Number(null) === 0）
    const nullish = hv.issueChallenge({ action: 'login', ip }).challenge
    const nullPoints = nullish.testAnswer.answer.points.map((point, index) => (
        index === 0 ? { x: null, y: point.y, t: point.t } : { ...point }
    ))
    const asNull = submit(hv, nullish, { ip, answer: { points: nullPoints } })

    assert.equal(asNull.ok, false)
    assert.equal(asNull.attemptsLeft, 2)

    // 点不是对象（数字 / 数组 / null）
    const weird = hv.issueChallenge({ action: 'login', ip }).challenge
    const weirdPoints = weird.testAnswer.answer.points.map((point, index) => (
        index === 0 ? [ point.x, point.y, point.t ] : { ...point }
    ))
    const asArray = submit(hv, weird, { ip, answer: { points: weirdPoints } })

    assert.equal(asArray.ok, false)
    assert.equal(asArray.attemptsLeft, 2)

    // 正常数字坐标仍然通过
    const normal = hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(submit(hv, normal, { ip }).ok, true)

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

// ———— shape 图形找同 ————

test('shape 题目：下发示例与候选 SVG，不泄露正确下标；选中正确项通过，错项 / 非法值失败', () =>
{
    const { hv } = setup({ types: [ 'shape' ], minSolveMs: { shape: 0 } })
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(challenge.type, 'shape')
    assert.equal(challenge.options.length, 5)
    assert.ok(challenge.target.startsWith('<svg'))
    assert.ok(challenge.options.every((svg) => svg.startsWith('<svg') && svg.includes('<path')))

    // 答案下标只在服务端
    assert.equal('answerIndex' in challenge, false)
    assert.equal('secret' in challenge, false)

    const rightIndex = challenge.testAnswer.answer.index
    const wrongIndex = (rightIndex + 1) % challenge.options.length

    // 选错：失败并扣次数
    const wrong = submit(hv, challenge, { ip: '1.1.1.1', answer: { index: wrongIndex } })

    assert.equal(wrong.ok, false)
    assert.equal(wrong.error, 'failed')
    assert.equal(wrong.attemptsLeft, 2)

    // 字符串 / 越界都不认
    assert.equal(submit(hv, challenge, { ip: '1.1.1.1', answer: { index: String(rightIndex) } }).ok, false)
    assert.equal(submit(hv, challenge, { ip: '1.1.1.1', answer: { index: 99 } }).ok, false)

    // 上面三次错误已经把题目作废了；重新发一道用标准答案通过
    const next = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge

    assert.equal(next.type, 'shape')

    const passed = submit(hv, next, { ip: '1.1.1.1' })

    assert.equal(passed.ok, true)
    assert.equal(typeof passed.token, 'string')

    hv.dispose()
})

// ———— trace 轨迹描线 ————

test('trace 题目：路径 SVG 与起终点公开；标准 / 带抖动轨迹通过；瞬移 / 太快 / 时间倒流 / 原地乱点被拒', () =>
{
    const { hv } = setup({ types: [ 'trace' ], minSolveMs: { trace: 0 } })
    const { challenge } = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' })

    assert.equal(challenge.type, 'trace')
    assert.ok(challenge.svg.startsWith('<svg'))
    assert.ok(challenge.svg.includes('stroke-dasharray'))
    assert.ok(challenge.start && Number.isFinite(challenge.start.x) && Number.isFinite(challenge.start.y))
    assert.ok(challenge.end && Number.isFinite(challenge.end.x) && Number.isFinite(challenge.end.y))
    assert.equal('points' in challenge, false)
    assert.equal('secret' in challenge, false)

    // 标准轨迹通过
    assert.equal(submit(hv, challenge, { ip: '1.1.1.1' }).ok, true)

    // 带一点手抖的轨迹也能过
    const jittered = hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const jitterTrace = jittered.testAnswer.behavior.trace.map(([ t, x, y ]) => [ t, x + ((t % 7) - 3), y - ((t % 5) - 2) ])
    const okJitter = submit(hv, jittered, {
        ip: '1.1.1.1',
        answer: {},
        behavior: { interaction: 'pointer', trace: jitterTrace }
    })

    assert.equal(okJitter.ok, true)

    // 只交起点 + 终点：样本太少
    const teleport = hv.issueChallenge({ action: 'login', ip: '9.9.9.1' }).challenge
    const tooFew = submit(hv, teleport, {
        ip: '9.9.9.1',
        answer: {},
        behavior: { interaction: 'pointer', trace: [ [ 0, teleport.start.x, teleport.start.y ], [ 600, teleport.end.x, teleport.end.y ] ] }
    })

    assert.equal(tooFew.ok, false)

    // 太快：整条路径 65 个点只花了不到 100ms
    const rush = hv.issueChallenge({ action: 'login', ip: '9.9.9.1' }).challenge
    const rushTrace = rush.testAnswer.behavior.trace.map(([ , x, y ], index) => [ index * 1.2, x, y ])
    const tooFast = submit(hv, rush, {
        ip: '9.9.9.1',
        answer: {},
        behavior: { interaction: 'pointer', trace: rushTrace }
    })

    assert.equal(tooFast.ok, false)

    // 时间倒流
    const reversed = hv.issueChallenge({ action: 'login', ip: '9.9.9.1' }).challenge
    const reversedTrace = reversed.testAnswer.behavior.trace.map(([ t, x, y ]) => [ 10_000 - t, x, y ])
    const backwards = submit(hv, reversed, {
        ip: '9.9.9.1',
        answer: {},
        behavior: { interaction: 'pointer', trace: reversedTrace }
    })

    assert.equal(backwards.ok, false)

    // 原地乱点（没沿路径走）
    const hover = hv.issueChallenge({ action: 'login', ip: '9.9.9.1' }).challenge
    const hoverTrace = Array.from({ length: 24 }, (_, index) => [ index * 20, hover.start.x + (index % 5), hover.start.y + (index % 3) ])
    const stayed = submit(hv, hover, {
        ip: '9.9.9.1',
        answer: {},
        behavior: { interaction: 'pointer', trace: hoverTrace }
    })

    assert.equal(stayed.ok, false)

    hv.dispose()
})

// ———— 风险评分与自适应加难 ————

test('行为遥测：webdriver / 非可信事件被风险评分判错；正常遥测通过且通行证带 riskScore / type', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const ip = '1.1.1.1'

    const bad = hv.issueChallenge({ action: 'login', ip }).challenge
    const driver = submit(hv, bad, {
        ip,
        behavior: {
            ...bad.testAnswer.behavior,
            telemetry: { webdriver: true, trusted: true, pointerMoves: 10, pointerType: 'mouse' }
        }
    })

    assert.equal(driver.ok, false)
    assert.equal(driver.error, 'failed')

    const forged = hv.issueChallenge({ action: 'login', ip }).challenge
    const untrusted = submit(hv, forged, {
        ip,
        behavior: {
            ...forged.testAnswer.behavior,
            telemetry: { webdriver: false, trusted: false, pointerMoves: 10, pointerType: 'mouse' }
        }
    })

    assert.equal(untrusted.ok, false)

    // 鼠标零移动只加 0.35 分（不到封锁线 0.65）：放行但记入风险分
    const still = hv.issueChallenge({ action: 'login', ip }).challenge
    const zeroMove = submit(hv, still, {
        ip,
        behavior: {
            ...still.testAnswer.behavior,
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse' }
        }
    })

    assert.equal(zeroMove.ok, true)

    const peeked = hv.peekPass(zeroMove.token, { action: 'login', ip })

    assert.equal(peeked.ok, true)
    assert.equal(peeked.record.riskScore, 0.35)
    assert.equal(peeked.record.type, 'click')

    // 正常遥测：0 风险分
    const good = hv.issueChallenge({ action: 'login', ip }).challenge
    const normal = submit(hv, good, {
        ip,
        behavior: {
            ...good.testAnswer.behavior,
            telemetry: {
                webdriver: false,
                trusted: true,
                pointerMoves: 42,
                pointerType: 'mouse',
                moveDistance: 320,
                keystrokes: 0,
                visibilityChanges: 0,
                elapsedMs: 900
            }
        }
    })

    assert.equal(normal.ok, true)
    assert.equal(hv.peekPass(normal.token, { action: 'login', ip }).record.riskScore, 0)

    hv.dispose()
})

test('自适应加难：失败多了自动提高 PoW 难度，超过上限锁住，解锁后恢复', () =>
{
    const { hv, advance } = setup({
        types: [ 'pow' ],
        pow: { difficulty: 0 },
        hardening: { enabled: true, afterFails: 2, maxFails: 4, windowMs: 60_000, lockMs: 30_000, powExtra: 3 }
    })
    const ip = '9.9.9.9'
    const wrong = (challenge) => submit(hv, challenge, { ip, answer: { nonce: '' } })

    const first = hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(first.difficulty, 0)
    assert.equal(wrong(first).ok, false)
    assert.equal(wrong(first).ok, false)

    // 窗口内失败 2 次 → 开始加难（difficulty 0 + powExtra 3）
    const hardened = hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(hardened.difficulty, 3)
    assert.equal(wrong(hardened).ok, false)
    assert.equal(wrong(hardened).ok, false)

    // 失败 4 次 → 达到上限，锁住 30 秒
    const locked = hv.issueChallenge({ action: 'login', ip })

    assert.deepEqual(locked, { ok: false, error: 'locked', retryAfter: 30 })
    assert.equal(hv.issueChallenge({ action: 'login', ip }).error, 'locked')

    // 别的 IP 不受影响
    assert.equal(hv.issueChallenge({ action: 'login', ip: '8.8.8.8' }).ok, true)

    advance(30_001)

    const recovered = hv.issueChallenge({ action: 'login', ip })

    assert.equal(recovered.ok, true)
    assert.equal(recovered.challenge.difficulty, 0)

    hv.dispose()
})

// ———— 更严的行为校验 ————

test('click 题目：等间隔的机械点击节奏被拒，节奏有快有慢才过', () =>
{
    const { hv } = setup(CLICK_OPTIONS)
    const ip = '1.1.1.1'

    const uniform = hv.issueChallenge({ action: 'login', ip }).challenge
    const uniformPoints = uniform.testAnswer.answer.points.map((point, index) => ({ x: point.x, y: point.y, t: 100 + index * 150 }))
    const rejected = submit(hv, uniform, { ip, answer: { points: uniformPoints } })

    assert.equal(rejected.ok, false)
    assert.equal(rejected.attemptsLeft, 2)

    const natural = hv.issueChallenge({ action: 'login', ip }).challenge
    const stamps = [ 120, 260, 470 ]
    const naturalPoints = natural.testAnswer.answer.points.map((point, index) => ({ x: point.x, y: point.y, t: stamps[index] }))
    const passed = submit(hv, natural, { ip, answer: { points: naturalPoints } })

    assert.equal(passed.ok, true)

    hv.dispose()
})

test('checkSliderMoves：匀速机械轨迹被拒，键盘逐格移动豁免', () =>
{
    const config = { slider: { minDragMs: 120, minSamples: 6 } }
    const finalX = 140
    const moves = Array.from({ length: 8 }, (_, index) => [ index * 50, finalX * index / 7 ])

    assert.equal(checkSliderMoves({ moves }, finalX, config), false)
    assert.equal(checkSliderMoves({ interaction: 'keyboard', moves }, finalX, config), true)
})

// ———— rotate 旋转摆正 ————

test('rotate 题目：PNG 圆形场景与尺寸公开；标准答案通过；角度偏差 / 缺轨迹 / 样本太少被拒', () =>
{
    const { hv } = setup(ROTATE_OPTIONS)
    const ip = '1.1.1.1'
    const { challenge } = hv.issueChallenge({ action: 'login', ip })

    assert.equal(challenge.type, 'rotate')
    assert.equal(challenge.width, 200)
    assert.equal(challenge.height, 200)
    assert.ok(challenge.image.startsWith('data:image/png;base64,'))

    // 解出来的就是一张 200×200 的合法 PNG
    const png = Buffer.from(challenge.image.split(',')[1], 'base64')

    assert.deepEqual([ ...png.subarray(0, 4) ], [ 0x89, 0x50, 0x4E, 0x47 ])
    assert.equal(png.readUInt32BE(16), 200)
    assert.equal(png.readUInt32BE(20), 200)
    assert.equal(png.subarray(-8, -4).toString('ascii'), 'IEND')

    // 不泄露答案字段
    assert.equal('angle' in challenge, false)
    assert.equal('secret' in challenge, false)

    // 标准答案通过，通行证带 type=rotate
    const passed = submit(hv, challenge, { ip })

    assert.equal(passed.ok, true)

    const peeked = hv.peekPass(passed.token, { action: 'login', ip })

    assert.equal(peeked.ok, true)
    assert.equal(peeked.record.type, 'rotate')
    assert.equal(peeked.record.riskScore, 0)

    // 角度偏 15°：超出容差被判错
    const off = hv.issueChallenge({ action: 'login', ip }).challenge
    const wrongAngle = submit(hv, off, {
        ip,
        answer: { angle: (off.testAnswer.answer.angle + 15) % 360 },
        behavior: off.testAnswer.behavior
    })

    assert.equal(wrongAngle.ok, false)
    assert.equal(wrongAngle.error, 'failed')

    // 角度对但没轨迹：拒绝
    const bare = hv.issueChallenge({ action: 'login', ip }).challenge
    const noMoves = submit(hv, bare, { ip, answer: bare.testAnswer.answer, behavior: { interaction: 'pointer' } })

    assert.equal(noMoves.ok, false)

    // 角度对但只有起点 + 终点两个采样：拒绝
    const few = hv.issueChallenge({ action: 'login', ip }).challenge
    const fewMoves = submit(hv, few, {
        ip,
        answer: few.testAnswer.answer,
        behavior: { interaction: 'pointer', rotate: [ [ 0, 0 ], [ 320, Number(few.testAnswer.answer.angle) ] ] }
    })

    assert.equal(fewMoves.ok, false)

    hv.dispose()
})

test('checkRotateMoves：真人旋转通过，匀速机械轨迹被拒，键盘逐格旋转豁免，异常轨迹拒绝', () =>
{
    const config = { rotate: { minDragMs: 200, minSamples: 6 } }
    const finalAngle = 140
    const human = [
        [ 0, 0 ],
        [ 38, 12.4 ],
        [ 86, 41.8 ],
        [ 131, 80.5 ],
        [ 178, 112.3 ],
        [ 226, 134.6 ],
        [ 262, 140 ]
    ]

    assert.equal(checkRotateMoves({ interaction: 'pointer', rotate: human }, finalAngle, config), true)

    // 等时间等角度的匀速旋转（脚本插值）：拒绝；键盘逐格旋转豁免
    const uniform = Array.from({ length: 8 }, (_, index) => [ index * 40, finalAngle * index / 7 ])

    assert.equal(checkRotateMoves({ interaction: 'pointer', rotate: uniform }, finalAngle, config), false)
    assert.equal(checkRotateMoves({ interaction: 'keyboard', rotate: uniform }, finalAngle, config), true)

    // 样本太少
    assert.equal(checkRotateMoves({ rotate: [ [ 0, 0 ], [ 120, 70 ], [ 240, 140 ] ] }, finalAngle, config), false)

    // 时间倒流
    const backwards = human.map(([ t, deg ]) => [ 10_000 - t, deg ])

    assert.equal(checkRotateMoves({ rotate: backwards }, finalAngle, config), false)

    // 起点不在 0° 附近
    const shifted = human.map(([ t, deg ]) => [ t, deg + 40 ])

    assert.equal(checkRotateMoves({ rotate: shifted }, finalAngle + 40, config), false)

    // 终点与交卷角度不一致
    assert.equal(checkRotateMoves({ rotate: human }, finalAngle + 20, config), false)

    // 转得太快（总时长 < 200ms）
    const rushed = human.map(([ , deg ], index) => [ index * 22, deg ])

    assert.equal(checkRotateMoves({ rotate: rushed }, finalAngle, config), false)

    // 不是数组 / 空行为
    assert.equal(checkRotateMoves({}, finalAngle, config), false)
    assert.equal(checkRotateMoves(null, finalAngle, config), false)
})

test('行为遥测：键盘交互豁免零指针移动；耗时失真加风险分；click 不豁免', () =>
{
    const { hv } = setup(ROTATE_OPTIONS)
    const ip = '2.2.2.2'

    // rotate 用键盘完成：pointerMoves=0 不扣分
    const keyboard = hv.issueChallenge({ action: 'login', ip }).challenge
    const keyPass = submit(hv, keyboard, {
        ip,
        behavior: {
            ...keyboard.testAnswer.behavior,
            interaction: 'keyboard',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse', keystrokes: 12, elapsedMs: 900 }
        }
    })

    assert.equal(keyPass.ok, true)
    assert.equal(hv.peekPass(keyPass.token, { action: 'login', ip }).record.riskScore, 0)

    // 同样是 rotate 但声明是 pointer 交互：零指针移动照常扣 0.35
    const pointer = hv.issueChallenge({ action: 'login', ip }).challenge
    const pointerPass = submit(hv, pointer, {
        ip,
        behavior: {
            ...pointer.testAnswer.behavior,
            interaction: 'pointer',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse', elapsedMs: 900 }
        }
    })

    assert.equal(pointerPass.ok, true)
    assert.equal(hv.peekPass(pointerPass.token, { action: 'login', ip }).record.riskScore, 0.35)

    hv.dispose()

    // 客户端上报耗时远超服务端实际经过的时间：视为伪造遥测（impossible-elapsed，+0.35）
    const skewed = setup(ROTATE_OPTIONS)
    const challenge = skewed.hv.issueChallenge({ action: 'login', ip }).challenge

    skewed.advance(500)

    const forged = submit(skewed.hv, challenge, {
        ip,
        behavior: {
            ...challenge.testAnswer.behavior,
            interaction: 'pointer',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 40, pointerType: 'mouse', elapsedMs: 9000 }
        }
    })

    assert.equal(forged.ok, true)
    assert.equal(skewed.hv.peekPass(forged.token, { action: 'login', ip }).record.riskScore, 0.35)

    skewed.hv.dispose()

    // click 不是键盘可完成的题型：interaction=keyboard 不豁免零指针移动
    const click = setup(CLICK_OPTIONS)
    const first = click.hv.issueChallenge({ action: 'login', ip: '1.1.1.1' }).challenge
    const viaKeyboard = submit(click.hv, first, {
        ip: '1.1.1.1',
        behavior: {
            interaction: 'keyboard',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse', elapsedMs: 600 }
        }
    })

    assert.equal(viaKeyboard.ok, true)
    assert.equal(click.hv.peekPass(viaKeyboard.token, { action: 'login', ip: '1.1.1.1' }).record.riskScore, 0.35)

    click.hv.dispose()
})

test('行为遥测：trace 只能描线，interaction=keyboard 不豁免零指针移动', () =>
{
    const { hv } = setup({ types: [ 'trace' ], minSolveMs: { trace: 0 } })
    const ip = '3.3.3.3'
    const challenge = hv.issueChallenge({ action: 'login', ip }).challenge
    const result = submit(hv, challenge, {
        ip,
        behavior: {
            ...challenge.testAnswer.behavior,
            interaction: 'keyboard',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse', elapsedMs: 900 }
        }
    })

    assert.equal(result.ok, true)
    assert.equal(hv.peekPass(result.token, { action: 'login', ip }).record.riskScore, 0.35)

    hv.dispose()
})

test('自适应加难：失败逐级加难（一级 / 二级），rotate 容差随之收紧并封顶', () =>
{
    // 把轨迹终点挪到 target + offset，让误差只体现在角度容差上
    const shiftedAnswer = (challenge, offset) =>
    {
        const target = (challenge.testAnswer.answer.angle + offset) % 360
        const rotate = challenge.testAnswer.behavior.rotate.slice()

        rotate[rotate.length - 1] = [ rotate[rotate.length - 1][0], target ]

        return { answer: { angle: target }, behavior: { interaction: 'test', rotate } }
    }

    // 初始容差 7°：偏 6° 仍能通过，且通行证 level=0
    const fresh = setup(ROTATE_OPTIONS)
    const first = fresh.hv.issueChallenge({ action: 'login', ip: '7.7.7.7' }).challenge
    const relaxed = submit(fresh.hv, first, { ip: '7.7.7.7', ...shiftedAnswer(first, 6) })

    assert.equal(relaxed.ok, true)
    assert.equal(fresh.hv.peekPass(relaxed.token, { action: 'login', ip: '7.7.7.7' }).record.level, 0)
    fresh.hv.dispose()

    // afterFails=2：失败 2 次→一级（容差 5°），失败 4 次→二级（容差 3°）
    const hard = setup({
        types: [ 'rotate' ],
        minSolveMs: { rotate: 0 },
        hardening: { enabled: true, afterFails: 2, maxFails: 8, windowMs: 60_000, lockMs: 30_000 }
    })
    const ip = '7.7.7.7'
    const answerWith = (challenge, pack) => submit(hard.hv, challenge, { ip, ...pack })

    // 同一道题连续答错 2 次（偏 180° 必错）
    const doomed = hard.hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(answerWith(doomed, shiftedAnswer(doomed, 180)).ok, false)
    assert.equal(answerWith(doomed, shiftedAnswer(doomed, 180)).ok, false)

    // 一级加难：容差 7 - 2 = 5，偏 6° 被拒
    const level1 = hard.hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(answerWith(level1, shiftedAnswer(level1, 6)).ok, false)

    // 再答错一次凑足 4 次失败
    assert.equal(answerWith(doomed, shiftedAnswer(doomed, 180)).ok, false)

    // 二级加难：容差 7 - 4 = 3，偏 2° 仍在容差内 → 通过，且通行证记录 level=2
    const level2 = hard.hv.issueChallenge({ action: 'login', ip }).challenge
    const passed = answerWith(level2, shiftedAnswer(level2, 2))

    assert.equal(passed.ok, true)
    assert.equal(hard.hv.peekPass(passed.token, { action: 'login', ip }).record.level, 2)

    hard.hv.dispose()
})

test('内存上限：题目 / 通行证超过 limits 时淘汰最旧的，不会无限增长', () =>
{
    const { hv } = setup({
        types: [ 'shape' ],
        minSolveMs: { shape: 0 },
        limits: { maxChallenges: 3, maxPasses: 2 },
        challengeRateLimit: { windowMs: 60_000, max: 500 }
    })
    const ip = '5.5.5.5'
    const issued = []

    for(let i = 0; i < 5; i++)
        issued.push(hv.issueChallenge({ action: 'login', ip }).challenge)

    assert.equal(hv.size().challenges, 3)

    // 最旧的两道题已被淘汰
    assert.equal(submit(hv, issued[0], { ip }).error, 'expired')
    assert.equal(submit(hv, issued[1], { ip }).error, 'expired')

    // 后 3 道仍有效：全部答对拿 3 张通行证，但 maxPasses=2 只保留最新两张
    const tokens = issued.slice(2).map((challenge) => submit(hv, challenge, { ip }))

    assert.deepEqual(tokens.map((result) => result.ok), [ true, true, true ])
    assert.equal(hv.size().passes, 2)
    assert.equal(hv.peekPass(tokens[0].token, { action: 'login', ip }).error, 'missing')
    assert.equal(hv.peekPass(tokens[1].token, { action: 'login', ip }).ok, true)
    assert.equal(hv.peekPass(tokens[2].token, { action: 'login', ip }).ok, true)

    hv.dispose()
})

// ———— input 字符输入 ————

test('input 题目：PNG 图片与字符数公开；标准答案通过；大小写错 / 缺轨迹 / 纯粘贴被拒', () =>
{
    const { hv } = setup(INPUT_OPTIONS)
    const ip = '3.3.3.3'
    const { challenge } = hv.issueChallenge({ action: 'login', ip })

    assert.equal(challenge.type, 'input')
    assert.equal(challenge.width, 240)
    assert.equal(challenge.height, 72)
    assert.equal(challenge.length, 4)
    assert.ok(challenge.image.startsWith('data:image/png;base64,'))

    // 解出来的就是一张 240×72 的合法 PNG
    const png = Buffer.from(challenge.image.split(',')[1], 'base64')

    assert.deepEqual([ ...png.subarray(0, 4) ], [ 0x89, 0x50, 0x4E, 0x47 ])
    assert.equal(png.readUInt32BE(16), 240)
    assert.equal(png.readUInt32BE(20), 72)
    assert.equal(png.subarray(-8, -4).toString('ascii'), 'IEND')

    // 不泄露答案字段；标准答案包含数字 / 大写 / 小写各至少一个
    assert.equal('text' in challenge, false)
    assert.equal('secret' in challenge, false)

    const answerText = challenge.testAnswer.answer.text

    assert.equal(answerText.length, 4)
    assert.match(answerText, /[0-9]/)
    assert.match(answerText, /[A-Z]/)
    assert.match(answerText, /[a-z]/)

    // 标准答案通过，通行证带 type=input
    const passed = submit(hv, challenge, { ip })

    assert.equal(passed.ok, true)

    const peeked = hv.peekPass(passed.token, { action: 'login', ip })

    assert.equal(peeked.ok, true)
    assert.equal(peeked.record.type, 'input')
    assert.equal(peeked.record.riskScore, 0)

    // 文本对但把一个字母大小写翻转：判错（区分大小写）
    const flip = hv.issueChallenge({ action: 'login', ip }).challenge
    const flipText = flip.testAnswer.answer.text
    const letterIndex = [ ...flipText ].findIndex((ch) => /[A-Za-z]/.test(ch))
    const letter = flipText[letterIndex]
    const flippedLetter = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
    const flipped = flipText.slice(0, letterIndex) + flippedLetter + flipText.slice(letterIndex + 1)
    const wrongCase = submit(hv, flip, {
        ip,
        answer: { text: flipped },
        behavior: { interaction: 'keyboard', text: [ ...flip.testAnswer.behavior.text ] }
    })

    assert.equal(flipped === flipText, false)
    assert.equal(wrongCase.ok, false)
    assert.equal(wrongCase.error, 'failed')

    // 文本对但没有任何按键轨迹（脚本直接赋值 / 粘贴）：拒绝
    const bare = hv.issueChallenge({ action: 'login', ip }).challenge
    const noKeys = submit(hv, bare, { ip, answer: bare.testAnswer.answer, behavior: { interaction: 'keyboard' } })

    assert.equal(noKeys.ok, false)

    // 文本框与按键轨迹对不上（按键打的是别的字）：拒绝
    const mismatch = hv.issueChallenge({ action: 'login', ip }).challenge
    const keys = mismatch.testAnswer.answer.text.split('').map((ch, index) => [ index * 120 + 40, ch === 'a' ? 'b' : 'a' ])
    const wrongKeys = submit(hv, mismatch, {
        ip,
        answer: mismatch.testAnswer.answer,
        behavior: { interaction: 'keyboard', text: keys }
    })

    assert.equal(wrongKeys.ok, false)

    hv.dispose()
})

test('input 题目：answer 为字符串 / 空串等畸形值时正常判错，不抛异常', () =>
{
    const { hv } = setup(INPUT_OPTIONS)
    const ip = '2.2.2.2'

    // 空串曾让 typeof (answer && answer.text) 看起来是字符串，再读 .trim() 直接抛 TypeError
    for(const answer of [ '', 'abc', 0, false, [ 'x' ], null, { text: 123 }, { text: null } ])
    {
        const challenge = hv.issueChallenge({ action: 'login', ip }).challenge
        const result = submit(hv, challenge, { ip, answer, behavior: challenge.testAnswer.behavior })

        assert.equal(result.ok, false)
        assert.equal(result.error, 'failed')
        assert.equal(result.attemptsLeft, 2)
    }

    hv.dispose()
})

test('公开方法容错：传 null / 非对象参数不抛异常', () =>
{
    const { hv } = setup({ types: [ 'shape' ], minSolveMs: { shape: 0 } })

    assert.equal(hv.verifyAnswer(null).error, 'expired')
    assert.equal(hv.verifyAnswer().error, 'expired')
    assert.equal(hv.verifyAnswer({ id: null }).error, 'expired')
    assert.equal(hv.peekPass(null).error, 'missing')
    assert.equal(hv.peekPass(123, null).error, 'missing')
    assert.equal(hv.usePass(123, null).error, 'missing')
    assert.equal(hv.consumePass(null), false)

    const anonymous = hv.issueChallenge(null)

    assert.equal(anonymous.ok, true)
    assert.equal(anonymous.challenge.action, '')

    const ip = '9.9.9.9'
    const issued = hv.issueChallenge({ action: 'login', ip })
    const passed = submit(hv, issued.challenge, { ip })

    assert.equal(passed.ok, true)
    assert.equal(hv.peekPass(passed.token, null).error, 'ip')
    assert.equal(hv.usePass(passed.token, null).error, 'ip')
    assert.equal(hv.usePass(passed.token, { action: 'login', ip }).ok, true)

    hv.dispose()
})

test('input 字库：62 个字符齐全，均为 5×7 点阵且字形互不重复（g / q 可区分）', () =>
{
    const entries = Object.entries(INPUT_GLYPH_5X7)
    const expected = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

    assert.equal(entries.length, 62)
    assert.equal(entries.map(([ch]) => ch).sort().join(''), [ ...expected ].sort().join(''))

    const seen = new Map()

    for(const [ch, rows] of entries)
    {
        assert.equal(rows.length, 7, `${ch} 应为 7 行`)
        assert.ok(rows.every((row) => /^[01]{5}$/.test(row)), `${ch} 每行应为 5 位 0/1`)

        const pattern = rows.join('/')

        assert.ok(!seen.has(pattern), `${ch} 与 ${seen.get(pattern)} 字形重复`)
        seen.set(pattern, ch)
    }

    // 曾经 g / q 字形完全一样，无法分辨，这里钉死
    assert.notDeepEqual(INPUT_GLYPH_5X7.g, INPUT_GLYPH_5X7.q)
})

test('input 字符池避开易混字形：不会出现 0 / 1 / 8 / I / O / l / o', () =>
{
    const { hv } = setup({
        types: [ 'input' ],
        minSolveMs: { input: 0 },
        challengeRateLimit: { windowMs: 60_000, max: 10_000 }
    })
    const allowed = /^[2-79A-HJ-NP-Za-km-np-z]+$/

    for(let i = 0; i < 100; i++)
    {
        const challenge = hv.issueChallenge({ action: 'login', ip: '7.7.7.7' }).challenge
        const text = challenge.testAnswer.answer.text

        // 5×7 点阵加旋转 / 干扰后 0-O、1-I-l、8-B、c-o 太容易看混，出题池里直接不用
        assert.match(text, allowed)
        assert.match(text, /[2-79]/)
        assert.match(text, /[A-HJ-NP-Z]/)
        assert.match(text, /[a-km-np-z]/)
    }

    hv.dispose()
})

test('checkInputMoves：真人打字（含退格）通过，匀速机械打字被拒，粘贴 / 太快 / 时间倒流拒绝', () =>
{
    const config = { input: { minTypeMs: 240 } }
    const human = [ [ 0, 'A' ], [ 96, 'b' ], [ 214, '3' ], [ 365, 'X' ] ]

    assert.equal(checkInputMoves({ interaction: 'keyboard', text: human }, 'Ab3X', config), true)

    // 敲错一个再退格重敲：按栈还原后与最终文本一致
    const withBackspace = [ [ 0, 'A' ], [ 88, 'x' ], [ 171, 'Backspace' ], [ 262, 'b' ], [ 388, '3' ], [ 541, 'X' ] ]

    assert.equal(checkInputMoves({ text: withBackspace }, 'Ab3X', config), true)

    // 5 个字符、真人节奏（间隔不均）：通过
    const five = [ [ 0, 'q' ], [ 87, '7' ], [ 232, 'M' ], [ 341, 'e' ], [ 502, '2' ] ]

    assert.equal(checkInputMoves({ text: five }, 'q7Me2', config), true)

    // 等间隔匀速打字（脚本插值）：拒绝
    const uniform = Array.from({ length: 5 }, (_, index) => [ index * 100, 'Ab3Xy'[index] ])

    assert.equal(checkInputMoves({ text: uniform }, 'Ab3Xy', config), false)

    // 栈对不上（文本不是由这些按键打出来的，比如直接赋值 / 粘贴）：拒绝
    assert.equal(checkInputMoves({ text: human }, 'Ab3Y', config), false)
    assert.equal(checkInputMoves({ text: [[ 0, 'A' ], [ 120, 'b' ]] }, 'Ab3X', config), false)

    // 最后的退格把字符删掉了，最终文本与栈不符
    assert.equal(checkInputMoves({ text: [[ 0, 'A' ], [ 100, 'b' ], [ 260, 'Backspace' ]] }, 'Ab', config), false)

    // 打得太快（总时长 < 240ms）
    const rushed = human.map(([ , key ], index) => [ index * 30, key ])

    assert.equal(checkInputMoves({ text: rushed }, 'Ab3X', config), false)

    // 很稳但带几毫秒自然抖动的真人节奏（旧版 CV<3% 会误杀）：必须通过
    const steady = [ [ 0, 'A' ], [ 100, 'b' ], [ 201, '3' ], [ 303, 'X' ], [ 405, 'y' ] ]

    assert.equal(checkInputMoves({ text: steady }, 'Ab3Xy', { input: { minTypeMs: 100 } }), true)

    // 逐毫秒等间隔的机械节拍（无抖动）仍拒绝
    const metronome = Array.from({ length: 6 }, (_, index) => [ index * 100, 'Ab3Xyd'[index] ])

    assert.equal(checkInputMoves({ text: metronome }, 'Ab3Xyd', { input: { minTypeMs: 100 } }), false)

    // 时间倒流
    assert.equal(checkInputMoves({ text: human.map(([ t, key ]) => [ 10_000 - t, key ]) }, 'Ab3X', config), false)

    // 非法键名 / 空行为
    assert.equal(checkInputMoves({ text: [[ 0, 'Shift' ], [ 100, 'A' ], [ 200, 'b' ], [ 300, '3' ], [ 400, 'X' ]] }, 'Ab3X', config), false)
    assert.equal(checkInputMoves({}, 'Ab3X', config), false)
    assert.equal(checkInputMoves(null, 'Ab3X', config), false)
})

test('input 默认阈值不误伤手快的真人：4 个字符 120ms 打完且轨迹正确仍判对', () =>
{
    const { hv } = setup(INPUT_OPTIONS)
    const ip = '6.6.6.6'
    const challenge = hv.issueChallenge({ action: 'login', ip }).challenge
    const text = challenge.testAnswer.answer.text
    const fast = [ ...text ].map((ch, index) => [ index * 40, ch ])
    const passed = submit(hv, challenge, {
        ip,
        answer: { text },
        behavior: { interaction: 'keyboard', text: fast }
    })

    // 旧默认值 240ms 会把这种手快的正常输入判错
    assert.equal(passed.ok, true)

    hv.dispose()
})

test('行为遥测：input 是键盘题型，interaction=keyboard 豁免零指针移动', () =>
{
    const { hv } = setup(INPUT_OPTIONS)
    const ip = '4.4.4.4'
    const challenge = hv.issueChallenge({ action: 'login', ip }).challenge
    const passed = submit(hv, challenge, {
        ip,
        behavior: {
            ...challenge.testAnswer.behavior,
            interaction: 'keyboard',
            telemetry: { webdriver: false, trusted: true, pointerMoves: 0, pointerType: 'mouse', keystrokes: 7, elapsedMs: 1200 }
        }
    })

    assert.equal(passed.ok, true)
    assert.equal(hv.peekPass(passed.token, { action: 'login', ip }).record.riskScore, 0)

    hv.dispose()
})

test('自适应加难：input 字符数失败逐级加长（4 → 5 → 6）并封顶', () =>
{
    const hard = setup({
        types: [ 'input' ],
        minSolveMs: { input: 0 },
        hardening: { enabled: true, afterFails: 2, maxFails: 8, windowMs: 60_000, lockMs: 30_000 }
    })
    const ip = '8.8.8.8'
    const wrongOf = (challenge) =>
    {
        const text = challenge.testAnswer.answer.text
        const swapped = text[text.length - 1] === 'Z' ? 'Y' : 'Z'

        return { answer: { text: text.slice(0, -1) + swapped }, behavior: challenge.testAnswer.behavior }
    }

    const doomed = hard.hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(doomed.length, 4)

    // 同题错 2 次 → 一级加难，字符数 +1
    assert.equal(submit(hard.hv, doomed, { ip, ...wrongOf(doomed) }).ok, false)
    assert.equal(submit(hard.hv, doomed, { ip, ...wrongOf(doomed) }).ok, false)

    const level1 = hard.hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(level1.length, 5)

    // 一级题再错 2 次（共 4 次）→ 二级加难，字符数再 +1（封顶 maxLength=6）
    assert.equal(submit(hard.hv, level1, { ip, ...wrongOf(level1) }).ok, false)
    assert.equal(submit(hard.hv, level1, { ip, ...wrongOf(level1) }).ok, false)

    const level2 = hard.hv.issueChallenge({ action: 'login', ip }).challenge

    assert.equal(level2.length, 6)

    const passed = submit(hard.hv, level2, { ip })

    assert.equal(passed.ok, true)
    assert.equal(hard.hv.peekPass(passed.token, { action: 'login', ip }).record.level, 2)

    hard.hv.dispose()
})
