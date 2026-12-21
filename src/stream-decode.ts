import { OrderFromJSON } from '../generated/src/models/Order'
import { PositionFromJSON } from '../generated/src/models/Position'
import { QuoteFromJSON } from '../generated/src/models/Quote'
import type { PositionChange, ServerMessage } from './stream-types'

/** The members of a message that are times; the wire sends them as ISO 8601 text, the SDK hands them over as `Date`, as REST does. */
const TIMES = new Set(['ts', 'since', 'asOf', 'expiresAt'])

/** The camelCase of the member names seen so far: a stream sends the same few dozen names in every message. Bounded, so a server that invented names could not grow it. */
const CAMEL = new Map<string, string>()
const CAMEL_LIMIT = 512

function camel(name: string): string {
    let converted = CAMEL.get(name)

    if (converted === undefined) {
        converted = name.replace(/_([a-z0-9])/g, (_, letter: string) =>
            letter.toUpperCase(),
        )

        if (CAMEL.size < CAMEL_LIMIT) {
            CAMEL.set(name, converted)
        }
    }

    return converted
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `connection_account_id` -> `connectionAccountId` at every depth, and the time members as `Date`. */
export function camelize(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(camelize)
    }

    if (!isObject(value)) {
        return value
    }

    const out: Record<string, unknown> = {}

    for (const [key, member] of Object.entries(value)) {
        const name = camel(key)
        const time =
            TIMES.has(name) && typeof member === 'string'
                ? new Date(member)
                : undefined

        out[name] =
            time !== undefined && !Number.isNaN(time.getTime())
                ? time
                : camelize(member)
    }

    return out
}

/**
 * A message of the wire as the SDK shows it: camelCase, with `Date` times, and the `order` (the wire's `data`), `position` (its `data`) and `quote` it carries read by
 * the same converters as the REST answers. Returns `undefined` for a message whose payload is not what its type says, which the stream
 * hands on as an `unknown` event with the raw JSON instead of throwing.
 */
export function decode(
    type: string,
    raw: Record<string, unknown>,
): ServerMessage | undefined {
    try {
        return convert(type, raw)
    } catch {
        return undefined
    }
}

/** An order as the REST converter reads it: a broker that reports no `legs` has none. */
function orderOf(
    order: Record<string, unknown>,
): ReturnType<typeof OrderFromJSON> {
    return OrderFromJSON({ legs: [], ...order })
}

function convert(
    type: string,
    raw: Record<string, unknown>,
): ServerMessage | undefined {
    const { data, fill, ...rest } = raw

    switch (type) {
        case 'quote':
            return isObject(data)
                ? ({
                      ...(camelize(rest) as object),
                      data: QuoteFromJSON(data),
                  } as ServerMessage)
                : undefined
        case 'order':
            // The order is the `data` of the wire message, the same shape as a REST order (with `legs` empty when the broker has none).
            return isObject(data)
                ? ({
                      ...(camelize(rest) as object),
                      order: orderOf(data),
                      ...(fill === undefined || fill === null
                          ? {}
                          : { fill: camelize(fill) }),
                  } as ServerMessage)
                : undefined
        case 'position':
            return isObject(data) && typeof data['symbol'] === 'string'
                ? ({
                      ...(camelize(rest) as object),
                      position: camelize(data) as PositionChange,
                  } as ServerMessage)
                : undefined
        case 'snapshot': {
            const item =
                rest['stream'] === 'orders'
                    ? orderOf
                    : rest['stream'] === 'positions'
                      ? PositionFromJSON
                      : undefined

            return item !== undefined && Array.isArray(data)
                ? ({
                      ...(camelize(rest) as object),
                      data: data.map(entry => item(entry)),
                  } as ServerMessage)
                : undefined
        }
        default:
            return camelize(raw) as ServerMessage
    }
}
