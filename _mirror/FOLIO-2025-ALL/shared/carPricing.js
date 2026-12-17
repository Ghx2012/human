/**
 * 造车厂定价与配置校验（前端 / 服务端共用同一份，避免两边价格漂移）
 *
 * 服务端只信任这里的计算结果：前端传来的配置先 normalize，再由 quoteCar 算价，
 * 报价落库后下单直接读库里的价格，客户端改不了价。
 */

export const CAR_MODELS = {
    compact: { price: 800, buildSeconds: 3 * 60 },
    roadster: { price: 1200, buildSeconds: 4 * 60 },
    suv: { price: 1400, buildSeconds: 5 * 60 },
    gt: { price: 1600, buildSeconds: 6 * 60 },
    rally: { price: 2000, buildSeconds: 8 * 60 },
    baja: { price: 2400, buildSeconds: 10 * 60 },
    hyper: { price: 3600, buildSeconds: 12 * 60 },
}

export const CAR_FINISHES = { gloss: 0, matte: 0, metal: 200 }
export const CAR_WHEELS = { classic: 0, sport: 300, offroad: 500 }
export const CAR_WINGS = { none: 0, small: 250, big: 450 }
export const CAR_LIGHTS = { stock: 0, neon: 200, breath: 350 }
export const CAR_LIVERIES = { none: 0, stripes: 400, gradient: 600 }
export const CAR_BODYKITS = { stock: 0, street: 500, widebody: 900 }
export const CAR_EXHAUSTS = { stock: 0, sport: 350, titanium: 700 }
export const CAR_SUSPENSIONS = { stock: 0, sport: 400, lifted: 600 }
export const CAR_INTERIORS = { stock: 0, sport: 600, luxury: 1000 }
export const CAR_WHEEL_COLORS = { silver: 0, black: 150, gold: 250, bronze: 250 }
export const CAR_CALIPERS = { black: 0, red: 100, yellow: 100, blue: 100 }

// DIY：在 8 个预设色之外自己调色相，单收一笔选装费
export const CAR_CUSTOM_PAINT_PRICE = 300

export const CAR_EXPRESS_MULTIPLIER = 1.4
export const CAR_QUOTE_TTL_MS = 10 * 60 * 1000
export const CAR_DAILY_ORDER_LIMIT = 3
export const CAR_CANCEL_REFUND_RATE = 0.8

function clamp01(value, fallback)
{
    const number = Number(value)

    return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback
}

function pick(value, options, fallback)
{
    const key = String(value || '')

    return Object.prototype.hasOwnProperty.call(options, key) ? key : fallback
}

/**
 * 漆面选装价：漆面本身 + DIY 自定义色相。
 * paint 必须已经过 normalizePaint / normalizeCarConfig。
 */
export function paintPrice(paint)
{
    const finish = CAR_FINISHES[paint.finish] ?? 0

    return finish + (paint.custom === true ? CAR_CUSTOM_PAINT_PRICE : 0)
}

function normalizePaint(raw, fallbackFinish)
{
    const paint = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const finish = pick(paint.finish ?? fallbackFinish, CAR_FINISHES, null)

    if(!finish)
        return null

    return {
        h: clamp01(paint.h, 0.61),
        s: clamp01(paint.s, 0.82),
        l: clamp01(paint.l, 0.5),
        finish,
        custom: paint.custom === true,
    }
}

/**
 * 校验并归一化配置。非法配置返回 null。
 */
export function normalizeCarConfig(raw)
{
    if(!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null

    const model = String(raw.model || '')

    if(!Object.prototype.hasOwnProperty.call(CAR_MODELS, model))
        return null

    const paint = normalizePaint(raw.paint, raw.finish)

    if(!paint)
        return null

    return {
        model,
        paint,
        wheels: pick(raw.wheels, CAR_WHEELS, 'classic'),
        wing: pick(raw.wing, CAR_WINGS, 'none'),
        lights: pick(raw.lights, CAR_LIGHTS, 'stock'),
        livery: pick(raw.livery, CAR_LIVERIES, 'none'),
        bodykit: pick(raw.bodykit, CAR_BODYKITS, 'stock'),
        exhaust: pick(raw.exhaust, CAR_EXHAUSTS, 'stock'),
        suspension: pick(raw.suspension, CAR_SUSPENSIONS, 'stock'),
        interior: pick(raw.interior, CAR_INTERIORS, 'stock'),
        wheelColor: pick(raw.wheelColor, CAR_WHEEL_COLORS, 'silver'),
        caliper: pick(raw.caliper, CAR_CALIPERS, 'black'),
        express: raw.express === true,
    }
}

/**
 * 改装工位只换漆，校验方式与下单一致。非法漆面返回 null。
 */
export function normalizeTunePaint(raw)
{
    return normalizePaint(raw, null)
}

/**
 * 按配置算价与工时。配置必须来自 normalizeCarConfig。
 */
export function quoteCar(config)
{
    const model = CAR_MODELS[config.model]

    const breakdown = {
        base: model.price,
        paint: paintPrice(config.paint),
        wheels: CAR_WHEELS[config.wheels],
        wing: CAR_WINGS[config.wing],
        lights: CAR_LIGHTS[config.lights],
        livery: CAR_LIVERIES[config.livery],
        bodykit: CAR_BODYKITS[config.bodykit],
        exhaust: CAR_EXHAUSTS[config.exhaust],
        suspension: CAR_SUSPENSIONS[config.suspension],
        interior: CAR_INTERIORS[config.interior],
        wheelColor: CAR_WHEEL_COLORS[config.wheelColor],
        caliper: CAR_CALIPERS[config.caliper],
        express: 0,
    }

    let price = breakdown.base
        + breakdown.paint
        + breakdown.wheels
        + breakdown.wing
        + breakdown.lights
        + breakdown.livery
        + breakdown.bodykit
        + breakdown.exhaust
        + breakdown.suspension
        + breakdown.interior
        + breakdown.wheelColor
        + breakdown.caliper
    let buildSeconds = model.buildSeconds

    if(config.express)
    {
        const expressPrice = Math.ceil(price * CAR_EXPRESS_MULTIPLIER)

        breakdown.express = expressPrice - price
        price = expressPrice
        buildSeconds = Math.max(30, Math.round(buildSeconds * 0.5))
    }

    return { price, breakdown, buildSeconds }
}
