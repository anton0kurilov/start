import type {Item} from '../app/types'

const day = 86400000
const filler =
    /^(?:для|как|или|при|это|его|что|свой|свою|свои|нов(?:ый|ые|ую|ая|ое|ых)|перв(?:ый|ая|ые)|компания|стало|известно|сегодня|the|and|new|for|with)$/
const actions = [
    /^(?:представи|представлен|показал|анонсир|презентов|показан|unveil|announc)/,
    /^(?:выпус|выш(?:ел|ла|ли|ло)|релиз|releas)/,
    /^(?:продаж|предзаказ|поступил|sale)/,
    /^(?:стоим|цен[аыуе]|подорож|подешев|price)/,
    /^(?:отмен|отлож|перенес|cancel)/,
    /^(?:утеч|слух|инсайдер|leak|rumou?r)/,
    /^(?:обзор|тест|review)/,
]
const product =
    /^(?:смартфон|наушник|планшет|телевизор|ноутбук|монитор|процессор|видеокарт|камер|часы)/
const variant = /^(?:pro|max|plus|mini|air|ultra|lite|se|не|нет|без|not|no)$/

export function eventSignature(item: Pick<Item, 'title' | 'date'>) {
    const tokens =
        item.title
            .toLowerCase()
            .replaceAll('ё', 'е')
            .match(/[\p{L}\p{N}]+/gu) ?? []
    const facts = new Set<string>()
    const qualifiers = new Set<string>()
    const products = new Set<string>()
    const names = new Set<string>()
    const verbs = new Set<number>()
    for (const token of tokens) {
        if (/\d/.test(token) || variant.test(token)) qualifiers.add(token)
        const action = actions.findIndex((pattern) => pattern.test(token))
        if (action >= 0) verbs.add(action)
        else if (
            token.length >= 3 &&
            !filler.test(token) &&
            !variant.test(token)
        ) {
            facts.add(token)
            if (/^[a-z]+$/.test(token)) names.add(token)
            const kind = token.match(product)?.[0]
            if (kind) products.add(kind)
        }
    }
    return {
        time: item.date?.getTime(),
        title: tokens.join(' '),
        descriptive:
            new Set(tokens.filter((token) => token.length >= 3)).size >= 5,
        facts,
        qualifiers: [...qualifiers].sort().join(' '),
        products: [...products].sort().join(' '),
        names: [...names].sort().join(' '),
        action: [...verbs].sort().join(' '),
    }
}

export type EventEntry = {
    event: ReturnType<typeof eventSignature>
    sourceKey: string
    vector?: readonly number[]
}

// Encoder output is unit length. Compare only against the selected article,
// never a chain of neighbours that can bridge two different stories.
export function sameEvent(a: EventEntry, b: EventEntry) {
    const left = a.event,
        right = b.event
    if (!left.time || !right.time || Math.abs(left.time - right.time) > day)
        return false
    if (left.descriptive && left.title === right.title) return true
    if (
        a.sourceKey === b.sourceKey ||
        left.qualifiers !== right.qualifiers ||
        left.names !== right.names ||
        (left.products && right.products && left.products !== right.products) ||
        left.action !== right.action
    )
        return false
    let shared = 0
    for (const word of left.facts) if (right.facts.has(word)) shared++
    if (shared < 2) return false
    const size = Math.max(left.facts.size, right.facts.size)
    if (
        shared === size &&
        (shared >= 4 || (left.action && (shared >= 3 || left.qualifiers)))
    )
        return true
    if (
        shared >= 4 &&
        shared / size >= 0.8 &&
        shared === Math.min(left.facts.size, right.facts.size)
    )
        return true
    if (
        !a.vector ||
        !b.vector ||
        a.vector.length !== b.vector.length ||
        shared / size < 0.5 ||
        (shared < 3 && !(left.action && left.qualifiers)) ||
        (!left.action && shared < 4)
    )
        return false
    let similarity = 0
    for (let i = 0; i < a.vector.length; i++)
        similarity += a.vector[i] * b.vector[i]
    return similarity >= 0.95
}
