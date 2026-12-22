import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { WebSocket as WS, WebSocketServer } from 'ws'
import {
    ApiError,
    ConfigurationError,
    InvalidArgumentError,
    PermissionDeniedError,
    RateLimitError,
    TradersPostError,
    StreamClosedError,
    StreamReplacedError,
    StreamSubscriptionRefusedError,
    createClient,
    type StreamEvent,
} from '../src'
import {
    createStream,
    type StreamClock,
    type StreamOptions,
    type WebSocketConstructor,
    type WebSocketLike,
} from '../src/stream'
import type { StreamingSession } from '../generated/src/models/StreamingSession'

// --------------------------------------------------------------------------------------------------------- fakes

const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve))
    }
}

/** Time that moves only when the test says so. */
class FakeClock implements StreamClock {
    time = Date.parse('2026-01-02T15:04:05Z')
    private timers = new Map<number, { at: number; run: () => void }>()
    private counter = 0

    now(): number {
        return this.time
    }

    setTimeout(run: () => void, milliseconds: number): unknown {
        const id = ++this.counter
        this.timers.set(id, { at: this.time + milliseconds, run })

        return id
    }

    clearTimeout(handle: unknown): void {
        this.timers.delete(handle as number)
    }

    get pending(): number {
        return this.timers.size
    }

    async advance(milliseconds: number): Promise<void> {
        const end = this.time + milliseconds

        for (;;) {
            await settle()
            const due = [...this.timers.entries()]
                .filter(([, timer]) => timer.at <= end)
                .sort((a, b) => a[1].at - b[1].at)[0]

            if (due === undefined) {
                break
            }

            this.timers.delete(due[0])
            this.time = Math.max(this.time, due[1].at)
            due[1].run()
        }

        this.time = end
        await settle()
    }
}

type Listener = (event: {
    data?: unknown
    code?: number
    reason?: string
}) => void

class FakeSocket implements WebSocketLike {
    readonly sent: Record<string, unknown>[] = []
    closedWith: [number | undefined, string | undefined] | undefined
    private listeners = new Map<string, Set<Listener>>()

    constructor(
        readonly url: string,
        readonly protocols: string | string[] | undefined,
        readonly options: { headers?: Record<string, string> } | undefined,
    ) {}

    addEventListener(type: string, listener: Listener): void {
        const set = this.listeners.get(type) ?? new Set()
        set.add(listener)
        this.listeners.set(type, set)
    }

    removeEventListener(type: string, listener: Listener): void {
        this.listeners.get(type)?.delete(listener)
    }

    private refusal: ((request: object, response: never) => void) | undefined

    /** Only the `ws` package has it: the handshake refusal shows its status. */
    on(
        _event: 'unexpected-response',
        listener: (request: object, response: never) => void,
    ): void {
        this.refusal = listener
    }

    /** The gateway refuses the handshake with an HTTP status. */
    refuse(statusCode: number, headers: Record<string, string> = {}): void {
        this.refusal?.({}, { statusCode, headers } as never)
    }

    /** Answers every ping, as a healthy gateway does. */
    pong = false

    send(data: string): void {
        const command = JSON.parse(data) as Record<string, unknown>
        this.sent.push(command)

        if (this.pong && command.op === 'ping') {
            queueMicrotask(() => this.say({ type: 'pong', id: command.id }))
        }
    }

    close(code?: number, reason?: string): void {
        this.closedWith = [code, reason]
    }

    get listening(): number {
        return [...this.listeners.values()].reduce(
            (sum, set) => sum + set.size,
            0,
        )
    }

    /** The server says something. */
    say(message: unknown): void {
        for (const listener of this.listeners.get('message') ?? []) {
            listener({
                data:
                    typeof message === 'string'
                        ? message
                        : JSON.stringify(message),
            })
        }
    }

    /** The server (or the network) ends the connection. */
    drop(code: number, reason = ''): void {
        for (const listener of [...(this.listeners.get('close') ?? [])]) {
            listener({ code, reason })
        }
    }

    commands(op: string): Record<string, unknown>[] {
        return this.sent.filter(command => command.op === op)
    }
}

function sessionOf(n: number): StreamingSession {
    const endpoint = (name: string) => ({
        url: `wss://stream.example/${name}`,
        ticket: `${name}-ticket-${n}`,
        expiresAt: new Date(),
    })

    return {
        subprotocol: 'traderspost.v1',
        endpoints: { market: endpoint('market'), trading: endpoint('trading') },
        accounts: [],
        limits: {
            maxConnections: 2,
            maxSubscriptions: 25,
            maxSymbols: 100,
            maxMessageBytes: 16384,
        },
    } as unknown as StreamingSession
}

function harness(
    options: StreamOptions = {},
    open?: (n: number) => Promise<StreamingSession>,
    pong = false,
) {
    const clock = new FakeClock()
    const sockets: FakeSocket[] = []
    const events: StreamEvent[] = []
    let sessions = 0

    class Recorded extends FakeSocket {
        constructor(
            url: string,
            protocols?: string | string[],
            socketOptions?: { headers?: Record<string, string> },
        ) {
            super(url, protocols, socketOptions)
            this.pong = pong
            sockets.push(this)
        }
    }

    const stream = createStream(
        async () => {
            sessions++

            return open === undefined ? sessionOf(sessions) : open(sessions)
        },
        {
            clock,
            random: () => 0,
            webSocket: Recorded as unknown as WebSocketConstructor,
            ...options,
        },
    )

    stream.on('*', event => events.push(event))
    const finished = stream.start().then(
        () => undefined,
        (error: unknown) => error as Error,
    )

    return {
        stream,
        clock,
        sockets,
        events,
        finished,
        sessions: () => sessions,
        of: (type: string) => events.filter(event => event.type === type),
        hello(socket: FakeSocket, sessionId = 'ses_1', ttlMs = 900_000): void {
            socket.say({
                type: 'hello',
                ts: new Date(clock.time).toISOString(),
                protocol: 'traderspost.stream.v1',
                session_id: sessionId,
                expires_at: new Date(clock.time + ttlMs).toISOString(),
                heartbeat_interval_ms: 25000,
                limits: {
                    max_subscriptions: 25,
                    max_symbols: 100,
                    max_message_bytes: 16384,
                },
                accounts: [],
            })
        },
    }
}

const QUOTES = { channels: ['quotes' as const], symbols: ['AAPL'] }
const ORDERS = { channels: ['orders' as const, 'positions' as const] }

// ------------------------------------------------------------------------------------------------------ the protocol

test('connects with the subprotocol and the ticket of its own endpoint, then subscribes after hello', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    await settle()

    assert.equal(h.sockets.length, 2)
    const market = h.sockets.find(socket => socket.url.endsWith('/market'))!
    const trading = h.sockets.find(socket => socket.url.endsWith('/trading'))!
    assert.deepEqual(market.protocols, [
        'traderspost.v1',
        'ticket.market-ticket-1',
    ])
    assert.deepEqual(trading.protocols, [
        'traderspost.v1',
        `ticket.trading-ticket-1`,
    ])
    assert.equal(h.sessions(), 1, 'one session carries both endpoints')
    assert.equal(market.sent.length, 0, 'nothing is sent before hello')

    h.hello(market)
    await settle()
    assert.equal(market.sent.length, 1)
    assert.deepEqual(market.sent[0], {
        op: 'subscribe',
        id: 's1',
        channels: ['quotes'],
        symbols: ['AAPL'],
    })
    assert.equal(trading.sent.length, 0)
    assert.deepEqual(
        h
            .of('stream.connected')
            .map(event => (event as { endpoint: string }).endpoint),
        ['market'],
    )

    market.say({ type: 'subscribed', id: 's1', subscription_id: 'sub_1' })
    h.hello(trading, 'ses_2')
    await settle()
    assert.deepEqual(trading.sent[0], {
        op: 'subscribe',
        id: 's1',
        channels: ['orders', 'positions'],
    })

    await h.stream.close()
})

test('account.status and source.status carry the documented states: connecting, open, reconnecting, closed', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'account.status',
        channel: 'quotes',
        state: 'open',
        since: '2026-01-02T15:04:05Z',
    })
    h.sockets[0]!.say({
        type: 'source.status',
        source: 'sip',
        state: 'reconnecting',
    })
    h.sockets[0]!.say({
        type: 'account.status',
        channel: 'quotes',
        state: 'something-new',
    })
    await settle()

    const states = h.events
        .filter(
            event =>
                event.type === 'account.status' ||
                event.type === 'source.status',
        )
        .map(event => {
            if (
                event.type !== 'account.status' &&
                event.type !== 'source.status'
            ) {
                return assert.fail('a status')
            }

            // a switch on the documented values compiles and matches; any other string is kept
            switch (event.state) {
                case 'connecting':
                case 'open':
                case 'reconnecting':
                case 'closed':
                    return `documented:${event.state}`
                default:
                    return `other:${event.state}`
            }
        })

    assert.deepEqual(states, [
        'documented:open',
        'documented:reconnecting',
        'other:something-new',
    ])
    await h.stream.close()
})

test('a quote and an order come out typed, with their endpoint, and decimals stay strings', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'quote',
        ts: '2026-01-02T15:04:06Z',
        subscriptions: ['sub_1'],
        source: {
            connection_account_id: 'a1',
            mode: 'paper',
            broker_slug: 'alpaca',
            platform_broker_slug: 'alpaca',
        },
        data: {
            symbol: 'AAPL',
            asset_class: 'us_equity',
            bid: '189.10',
            ask: '189.12',
            last: '189.11',
            mark: null,
            quoted_at: '2026-01-02T15:04:05Z',
            status: 'realtime',
        },
    })
    await settle()

    const quote = h.of('quote')[0]!

    if (quote.type !== 'quote') {
        assert.fail('a quote')
    }

    assert.equal(quote.endpoint, 'market')
    assert.equal(quote.data.bid, '189.10')
    assert.equal(quote.data.mark, null)
    assert.equal(quote.source.brokerSlug, 'alpaca')
    assert.equal(quote.source.connectionAccountId, 'a1')
    assert.equal(quote.data.assetClass, 'us_equity') // the REST Quote model: camelCase
    assert.ok(quote.data.quotedAt instanceof Date)
    assert.ok(quote.ts instanceof Date)
    await h.stream.close()
})

test('a message of an unknown type, and a frame that is not JSON, are kept as unknown events and never crash the stream', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({ type: 'future.thing', shiny: true })
    h.sockets[0]!.say('not json')
    h.sockets[0]!.say({
        type: 'quote',
        ts: 'x',
        subscriptions: [],
        source: {},
        data: { symbol: 'AAPL', bid: null, ask: null, last: null },
        brandNewField: 1,
    })
    await settle()

    const unknown = h.of('unknown') as { messageType?: string; raw: unknown }[]
    assert.equal(unknown.length, 2)
    assert.equal(unknown[0]!.messageType, 'future.thing')
    assert.deepEqual(unknown[0]!.raw, { type: 'future.thing', shiny: true })
    assert.equal(unknown[1]!.raw, 'not json')
    assert.equal(h.of('quote').length, 1, 'the stream carries on')
    await h.stream.close()
})

test('pings with an id every 20 seconds, and a connection silent for 60 seconds is dropped and reconnected with a new session', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    const first = h.sockets[0]!
    h.hello(first)
    await settle()

    await h.clock.advance(20_000)
    assert.deepEqual(
        first.commands('ping').map(command => command.id),
        ['p1'],
    )
    first.say({ type: 'pong', id: 'p1' })
    await h.clock.advance(20_000)
    assert.equal(first.commands('ping').length, 2)
    assert.equal(h.of('stream.reconnecting').length, 0, 'a pong is life')

    // now the server says nothing
    await h.clock.advance(60_000)
    assert.equal(h.of('stream.reconnecting').length, 1)
    assert.equal(
        (h.of('stream.reconnecting')[0] as { reason: string }).reason,
        'silent',
    )
    assert.ok(first.closedWith, 'the dead socket is closed, not waited for')

    await h.clock.advance(1000)
    assert.equal(h.sockets.length, 2)
    assert.equal(h.sessions(), 2, 'a new session for the new connection')
    assert.deepEqual(h.sockets[1]!.protocols, [
        'traderspost.v1',
        'ticket.market-ticket-2',
    ])
    await h.stream.close()
})

test('resubscribes everything after a reconnect, and a subscription added later too', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    h.stream.subscribe({
        channels: ['quotes'],
        symbols: ['MSFT'],
        minIntervalMs: 250,
    })
    assert.equal(h.sockets[0]!.commands('subscribe').length, 2)

    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    h.hello(h.sockets[1]!, 'ses_2')
    await settle()

    assert.deepEqual(
        h.sockets[1]!.commands('subscribe').map(({ id, ...rest }) => rest),
        [
            { op: 'subscribe', channels: ['quotes'], symbols: ['AAPL'] },
            {
                op: 'subscribe',
                channels: ['quotes'],
                symbols: ['MSFT'],
                min_interval_ms: 250,
            },
        ],
    )
    assert.equal(
        (h.of('stream.connected')[1] as { reconnected: boolean }).reconnected,
        true,
    )
    await h.stream.close()
})

test('unsubscribe stops a subscription on the server and stops replaying it', async () => {
    const h = harness({})
    await settle()
    const subscription = h.stream.subscribe({
        channels: ['quotes'],
        symbols: ['AAPL'],
    })
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    h.sockets[0]!.say({
        type: 'subscribed',
        id: 's1',
        subscription_id: 'sub_9',
    })
    subscription.unsubscribe()
    assert.deepEqual(
        h.sockets[0]!.commands('unsubscribe').map(({ id, ...rest }) => rest),
        [{ op: 'unsubscribe', subscription_id: 'sub_9' }],
    )

    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    h.hello(h.sockets[1]!)
    await settle()
    assert.equal(h.sockets[1]!.commands('subscribe').length, 0)
    await h.stream.close()
})

test('renews the session before it ends with the ticket of its own endpoint, and schedules the next renewal from the answer', async () => {
    const h = harness({ subscriptions: [QUOTES] }, undefined, true)
    await settle()
    h.hello(h.sockets[0]!, 'ses_1', 900_000)
    await settle()
    assert.equal(h.sessions(), 1)

    await h.clock.advance(719_000)
    assert.equal(h.sessions(), 1)
    await h.clock.advance(2000)
    assert.equal(h.sessions(), 2)
    const [reauthorize] = h.sockets[0]!.commands('reauthorize')
    assert.equal(reauthorize!.ticket, 'market-ticket-2')

    h.sockets[0]!.say({
        type: 'reauthorized',
        id: reauthorize!.id,
        expires_at: new Date(h.clock.time + 900_000).toISOString(),
    })
    await h.clock.advance(721_000)
    assert.equal(h.sessions(), 3)
    assert.equal(h.sockets[0]!.commands('reauthorize').length, 2)
    assert.equal(h.sockets.length, 1, 'the stream was never dropped')
    await h.stream.close()
})

test('a failed renewal is reported, and the stream goes on until its session ends', async () => {
    let fail = false
    const h = harness(
        { subscriptions: [QUOTES] },
        async n => {
            if (fail) {
                throw new Error('network down')
            }

            return sessionOf(n)
        },
        true,
    )
    await settle()
    h.hello(h.sockets[0]!, 'ses_1', 900_000)
    await settle()
    fail = true
    await h.clock.advance(721_000)
    assert.equal(h.of('stream.renewal_failed').length, 1)
    assert.equal(h.sockets[0]!.commands('reauthorize').length, 0)
    assert.equal(h.sockets.length, 1)
    await h.stream.close()
})

// ------------------------------------------------------------------------------------------------- close codes

test('close 4403 is fatal: no reconnect, a closed event, and the error rejects start()', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(4403)
    await h.clock.advance(120_000)

    const error = await h.finished
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.closeCode, 4403)
    assert.equal(error.endpoint, 'market')
    assert.equal(h.sockets.length, 1)
    assert.equal(
        (h.of('stream.closed')[0] as { cause: string }).cause,
        'access-removed',
    )
    assert.equal(h.clock.pending, 0)
})

test('close 4400 is fatal too', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(4400, 'bad frame')
    await settle()

    const error = await h.finished
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.closeCode, 4400)
    assert.equal(h.sockets.length, 1)
})

test('close 4410 stops the endpoint without an error', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'goodbye',
        reason: 'idle',
        reconnect_after_ms: 1000,
    })
    h.sockets[0]!.drop(4410)
    await h.clock.advance(60_000)

    assert.equal(await h.finished, undefined)
    assert.equal(h.sockets.length, 1)
    assert.equal((h.of('stream.closed')[0] as { cause: string }).cause, 'idle')
})

test('close 4409 (replaced) raises to the reader, to start() and to a listener, and is not reconnected', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({ type: 'goodbye', reason: 'replaced' })
    h.sockets[0]!.drop(4409)
    await h.clock.advance(60_000)

    const error = await h.finished
    assert.ok(error instanceof StreamReplacedError)
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.closeCode, 4409)
    assert.equal(error.endpoint, 'market')
    assert.equal(h.sockets.length, 1)
    const closed = h.of('stream.closed')[0] as { cause: string; error?: Error }
    assert.equal(closed.cause, 'replaced')
    assert.equal(closed.error, error)
    assert.equal(h.of('goodbye').length, 1)
    assert.equal(h.clock.pending, 0)
})

test('close 4409 on one endpoint ends the other too, and the loop yields what came before it and then throws', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    const seen: string[] = []
    const failing = (async () => {
        for await (const event of h.stream) {
            seen.push(event.type)
        }
    })()
    await settle()
    h.hello(h.sockets[0]!)
    h.hello(h.sockets[1]!)
    h.sockets[0]!.drop(4409)

    await assert.rejects(failing, StreamReplacedError)
    assert.ok(seen.includes('stream.closed'))
    assert.equal(h.sockets[1]!.closedWith?.[0], 1000)
    await h.clock.advance(60_000)
    assert.equal(h.sockets.length, 2)
    assert.equal(h.clock.pending, 0)
})

for (const code of [4403, 4400]) {
    test(`close ${code} on one of two endpoints ends both at once`, async () => {
        const h = harness({ subscriptions: [QUOTES, ORDERS] })
        await settle()
        h.hello(h.sockets[0]!)
        h.hello(h.sockets[1]!)
        h.sockets[0]!.drop(code)

        const error = await h.finished
        assert.ok(error instanceof StreamClosedError)
        assert.equal(error.closeCode, code)
        assert.equal(h.sockets[1]!.closedWith?.[0], 1000)
        await h.clock.advance(60_000)
        assert.equal(h.sockets.length, 2)
        assert.equal(h.clock.pending, 0)
    })
}

test(
    'a refused handshake on one of two endpoints ends both at once',
    { timeout: 10_000 },
    async () => {
        const h = harness({ subscriptions: [QUOTES, ORDERS] })
        await settle()
        h.hello(h.sockets[1]!)
        h.sockets[0]!.refuse(403)
        await settle()

        const error = await h.finished
        assert.ok(error instanceof StreamClosedError)
        assert.equal(error.status, 403)
        assert.equal(h.sockets[1]!.closedWith?.[0], 1000)
        await h.clock.advance(60_000)
        assert.equal(h.sockets.length, 2)
        assert.equal(h.clock.pending, 0)
    },
)

test(
    'a refused session when one of two endpoints reconnects ends both at once',
    { timeout: 10_000 },
    async () => {
        const h = harness({ subscriptions: [QUOTES, ORDERS] }, async n => {
            if (n > 1) {
                throw new PermissionDeniedError('no scope', { status: 403 })
            }

            return sessionOf(n)
        })
        await settle()
        h.hello(h.sockets[0]!)
        h.hello(h.sockets[1]!)
        h.sockets[0]!.drop(1006)
        await h.clock.advance(5_000)

        assert.ok((await h.finished) instanceof PermissionDeniedError)
        assert.equal(h.sockets[1]!.closedWith?.[0], 1000)
        assert.equal(h.sockets.length, 2)
        assert.equal(h.clock.pending, 0)
    },
)

test('close 4409 reconnects when asked to', async () => {
    const again = harness({
        subscriptions: [QUOTES],
        reconnectOnReplaced: true,
    })
    await settle()
    again.hello(again.sockets[0]!)
    again.sockets[0]!.drop(4409)
    await again.clock.advance(1500)
    assert.equal(again.sockets.length, 2)
    await again.stream.close()
})

for (const code of [4401, 4408, 4429, 4500, 4509, 1000, 1006]) {
    test(`close ${code} reconnects with a back-off`, async () => {
        const h = harness({ subscriptions: [QUOTES] })
        await settle()
        h.hello(h.sockets[0]!)
        h.sockets[0]!.drop(code)
        await h.clock.advance(1000)
        assert.equal(h.sockets.length, 2)
        await h.stream.close()
    })
}

// ------------------------------------------------------------------------------------------------------- back-off

test('the back-off doubles up to its maximum, with jitter, and a goodbye sets the wait with up to 1.5 times of jitter', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    const delays = () =>
        h
            .of('stream.reconnecting')
            .map(event => (event as { delayMs: number }).delayMs)

    for (let n = 0; n < 7; n++) {
        h.sockets[n]!.drop(1006)
        await h.clock.advance(40_000)
    }

    assert.deepEqual(delays(), [1000, 2000, 4000, 8000, 16000, 30000, 30000])
    await h.stream.close()

    const slow = harness({ subscriptions: [QUOTES], random: () => 1 })
    await settle()
    slow.hello(slow.sockets[0]!)
    slow.sockets[0]!.say({
        type: 'goodbye',
        reason: 'restart',
        reconnect_after_ms: 2000,
    })
    slow.sockets[0]!.drop(4503)
    await settle()
    assert.equal(
        (slow.of('stream.reconnecting')[0] as { delayMs: number }).delayMs,
        2000 + 3000,
    )
    await slow.clock.advance(4999)
    assert.equal(slow.sockets.length, 1)
    await slow.clock.advance(2)
    assert.equal(slow.sockets.length, 2)
    await slow.stream.close()
})

test('a connection that stayed up for 30 seconds starts the back-off again', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    h.sockets[1]!.drop(1006)
    await h.clock.advance(2000)
    h.hello(h.sockets[2]!)
    await h.clock.advance(31_000)
    h.sockets[2]!.drop(1006)
    await settle()

    const delays = h
        .of('stream.reconnecting')
        .map(event => (event as { delayMs: number }).delayMs)
    assert.deepEqual(delays, [1000, 2000, 1000])
    await h.stream.close()
})

test('no reconnect comes sooner than the minimum wait, whatever the goodbye, Retry-After, base or jitter say, and a clean close is no exception', async () => {
    const h = harness({
        subscriptions: [QUOTES],
        backoffBaseMs: 0,
        backoffMaxMs: 0,
    })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'goodbye',
        reason: 'restart',
        reconnect_after_ms: 0,
    })
    h.sockets[0]!.drop(1001)
    await settle()
    h.sockets[0]!.drop(1000)
    await h.clock.advance(999)
    assert.equal(h.sockets.length, 1)
    await h.clock.advance(1)
    assert.equal(h.sockets.length, 2)

    // closed again at once after connecting: still a wait, and not a shorter one
    h.sockets[1]!.drop(1000)
    await h.clock.advance(999)
    assert.equal(h.sockets.length, 2)
    await h.clock.advance(1)
    assert.equal(h.sockets.length, 3)
    assert.ok(
        h
            .of('stream.reconnecting')
            .every(event => (event as { delayMs: number }).delayMs >= 1000),
    )
    await h.stream.close()
})

test('a connection counts as up from its hello: closing 29 seconds after it keeps the back-off, 30 resets it', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    const delays = () =>
        h
            .of('stream.reconnecting')
            .map(event => (event as { delayMs: number }).delayMs)
    await settle()
    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    // 20 s of connecting without a hello count for nothing
    await h.clock.advance(20_000)
    h.hello(h.sockets[1]!)
    await h.clock.advance(29_000)
    h.sockets[1]!.drop(1006)
    await settle()
    assert.deepEqual(delays(), [1000, 2000], '29 s up did not reset')

    await h.clock.advance(2000)
    h.hello(h.sockets[2]!)
    await h.clock.advance(30_000)
    h.sockets[2]!.drop(1006)
    await settle()
    assert.deepEqual(delays(), [1000, 2000, 1000], '30 s up reset it')
    await h.stream.close()
})

test('a Retry-After of the session request is waited in full (up to an hour) and never below the back-off, and an error a retry cannot fix stops the stream', async () => {
    const h = harness({ subscriptions: [QUOTES] }, async n => {
        throw new RateLimitError('slow down', {
            status: 429,
            retryAfter: n === 1 ? 900 : n === 2 ? 1 : 315_360_000,
        })
    })
    await settle()
    const delays = () =>
        h
            .of('stream.reconnecting')
            .map(event => (event as { delayMs: number }).delayMs)

    assert.deepEqual(delays(), [900_000])
    await h.clock.advance(899_999)
    assert.equal(h.sessions(), 1)
    await h.clock.advance(1)
    assert.equal(h.sessions(), 2)
    assert.deepEqual(
        delays(),
        [900_000, 2000],
        'Retry-After 1 s, but the second attempt backs off to 2 s',
    )
    await h.clock.advance(2000)
    assert.deepEqual(delays().at(-1), 3_600_000)
    await h.stream.close()

    for (const status of [401, 403, 422]) {
        const stopped = harness({ subscriptions: [QUOTES] }, async () => {
            throw new ApiError('refused', { status })
        })

        assert.ok((await stopped.finished) instanceof ApiError)
        assert.equal(stopped.sessions(), 1, String(status))
    }
})

test('quotes and orders share one session request at connect and at renewal, once each', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] }, undefined, true)
    await settle()
    assert.equal(h.sessions(), 1)
    assert.equal(h.sockets.length, 2)
    h.hello(h.sockets[0]!, 'a', 900_000)
    h.hello(h.sockets[1]!, 'b', 900_000)
    await settle()

    await h.clock.advance(721_000)
    assert.equal(h.sessions(), 2, 'both endpoints renewed with one session')
    for (const socket of h.sockets) {
        assert.equal(socket.commands('reauthorize').length, 1)
    }
    assert.notEqual(
        h.sockets[0]!.commands('reauthorize')[0]!.ticket,
        h.sockets[1]!.commands('reauthorize')[0]!.ticket,
    )

    // a reconnect of one endpoint asks for its own session
    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    assert.equal(h.sessions(), 3)
    await h.stream.close()
})

test('a failed renewal is not repeated until the next session', async () => {
    const h = harness(
        { subscriptions: [QUOTES] },
        async n => {
            if (n === 2) {
                throw new Error('down')
            }

            return sessionOf(n)
        },
        true,
    )
    await settle()
    h.hello(h.sockets[0]!, 'a', 900_000)
    await h.clock.advance(721_000)
    assert.equal(h.sessions(), 2)
    await h.clock.advance(150_000)
    assert.equal(h.sessions(), 2, 'no second attempt of the renewal')
    await h.stream.close()
})

test('a refused handshake: a 401 is tried once more with a fresh session, a second refusal ends the stream', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.sockets[0]!.refuse(401)
    await settle()
    assert.equal(h.of('stream.reconnecting').length, 1)
    await h.clock.advance(1000)
    assert.equal(h.sockets.length, 2)
    assert.equal(h.sessions(), 2, 'a fresh session')
    h.sockets[1]!.refuse(401)
    const error = await h.finished

    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.status, 401)
    assert.equal(h.sockets.length, 2, 'no third connection')
    assert.equal(
        (h.of('stream.closed')[0] as { cause: string }).cause,
        'handshake-refused',
    )
})

test('a 401 then a connection that said hello: the next 401 gets its one retry again', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.sockets[0]!.refuse(401)
    await h.clock.advance(1000)
    h.hello(h.sockets[1]!)
    h.sockets[1]!.drop(1006)
    await h.clock.advance(2000)
    h.sockets[2]!.refuse(401)
    await h.clock.advance(5000)
    assert.equal(h.sockets.length, 4, 'tried again after the second 401')
    await h.stream.close()
})

for (const status of [400, 403, 404, 405, 422]) {
    test(`a handshake refused with ${status} ends the stream at once, with the status on the error`, async () => {
        const h = harness({ subscriptions: [QUOTES] })
        await settle()
        h.sockets[0]!.refuse(status)
        const error = await h.finished

        assert.ok(error instanceof StreamClosedError)
        assert.equal(error.status, status)
        await h.clock.advance(60_000)
        assert.equal(h.sockets.length, 1)
        assert.equal(h.sessions(), 1)
    })
}

for (const status of [408, 429, 503]) {
    test(`a handshake refused with ${status} waits and reconnects, any number of times`, async () => {
        const h = harness({ subscriptions: [QUOTES] })
        await settle()

        for (let n = 0; n < 3; n++) {
            h.sockets[n]!.refuse(status, { 'retry-after': '1' })
            await h.clock.advance(60_000)
            assert.equal(h.sockets.length, n + 2)
        }

        await h.stream.close()
    })
}

test('close() interrupts a back-off wait at once and leaves no timer, session or socket behind', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(1006)
    await settle()
    assert.equal(h.of('stream.reconnecting').length, 1)

    await h.stream.close() // no clock.advance: the wait must not need time to pass
    await h.stream.close() // idempotent
    assert.equal(await h.finished, undefined)
    assert.equal(h.clock.pending, 0)
    assert.ok(
        h.sockets.every(
            socket =>
                socket.closedWith !== undefined || socket === h.sockets[0],
        ),
    )
    assert.equal(h.sockets[1]!.closedWith?.[0], 1000)
    assert.equal(
        h.sockets[1]!.listening,
        0 + 1,
        'only the error guard is left on the closed socket',
    )
})

test('an aborted signal ends the stream like close()', async () => {
    const controller = new AbortController()
    const h = harness({ subscriptions: [QUOTES], signal: controller.signal })
    await settle()
    h.hello(h.sockets[0]!)
    controller.abort()
    assert.equal(await h.finished, undefined)
    assert.equal(h.sockets[0]!.closedWith?.[0], 1000)
    assert.equal(h.clock.pending, 0)
})

// -------------------------------------------------------------------------------------------------- the session

test('a session the API refuses (403) stops the stream with that error; one it cannot give now is retried', async () => {
    const denied = harness({ subscriptions: [QUOTES] }, async () => {
        throw new PermissionDeniedError('no scope', { status: 403 })
    })
    const error = await denied.finished
    assert.ok(error instanceof PermissionDeniedError)
    assert.equal(denied.sockets.length, 0)

    const flaky = harness({ subscriptions: [QUOTES] }, async n => {
        if (n === 1) {
            throw new Error('connection reset')
        }

        return sessionOf(n)
    })
    await settle()
    assert.equal(flaky.sockets.length, 0)
    assert.equal(flaky.of('stream.reconnecting').length, 1)
    await flaky.clock.advance(1000)
    assert.equal(flaky.sockets.length, 1)
    await flaky.stream.close()
})

test('a token without the scope of an endpoint stops that endpoint with a clear error', async () => {
    const h = harness({ subscriptions: [ORDERS] }, async n => {
        const session = sessionOf(n)

        return {
            ...session,
            endpoints: { market: session.endpoints.market },
        } as unknown as StreamingSession
    })
    const error = await h.finished
    assert.ok(error instanceof StreamClosedError)
    assert.match(error.message, /stream:trading/)
})

const PAPER = {
    connection_account_id: 'paper1',
    mode: 'paper',
    broker_slug: 'traderspost',
    platform_broker_slug: 'traderspost',
    channels: ['quotes'],
}

function marketOnly(n: number): Promise<StreamingSession> {
    const session = sessionOf(n)

    return Promise.resolve({
        ...session,
        accounts: [
            {
                connectionAccountId: 'paper1',
                mode: 'paper',
                brokerSlug: 'traderspost',
                platformBrokerSlug: 'traderspost',
                name: 'TradersPost Paper',
                channels: ['quotes'],
            },
        ],
        endpoints: { market: session.endpoints.market },
    } as unknown as StreamingSession)
}

function marketHello(h: ReturnType<typeof harness>): void {
    h.sockets[0]!.say({
        type: 'hello',
        ts: new Date(h.clock.time).toISOString(),
        protocol: 'traderspost.stream.v1',
        session_id: 'ses_1',
        expires_at: new Date(h.clock.time + 900_000).toISOString(),
        heartbeat_interval_ms: 25000,
        limits: {
            max_subscriptions: 25,
            max_symbols: 100,
            max_message_bytes: 16384,
        },
        accounts: [PAPER],
        sources: [
            { source: 'massive', channels: ['quotes'] },
            { source: 'traderspost', channels: ['quotes'] },
        ],
    })
}

test('a market-only session with a Paper account (quotes only) delivers quotes tagged with the Paper account id', async () => {
    const h = harness({ subscriptions: [QUOTES] }, marketOnly)
    await settle()
    assert.equal(h.sockets.length, 1)
    assert.ok(h.sockets[0]!.url.endsWith('/market'))
    marketHello(h)
    await settle()

    const hello = h.of('hello')[0]!

    if (hello.type !== 'hello') {
        assert.fail('a hello')
    }

    assert.equal(hello.accounts.length, 1)
    assert.equal(hello.accounts[0]!.connectionAccountId, 'paper1')
    assert.equal(hello.accounts[0]!.brokerSlug, 'traderspost')
    assert.deepEqual(hello.accounts[0]!.channels, ['quotes'])

    h.sockets[0]!.say({
        type: 'quote',
        ts: '2026-01-02T15:04:06Z',
        subscriptions: ['sub_1'],
        source: PAPER,
        data: {
            symbol: 'AAPL',
            asset_class: 'us_equity',
            bid: '189.10',
            ask: '189.12',
            last: '189.11',
            mark: null,
            quoted_at: '2026-01-02T15:04:05Z',
            status: 'realtime',
        },
    })
    await settle()

    const quote = h.of('quote')[0]!

    if (quote.type !== 'quote') {
        assert.fail('a quote')
    }

    assert.equal(quote.endpoint, 'market')
    assert.equal(quote.source.connectionAccountId, 'paper1')
    assert.equal(quote.source.mode, 'paper')
    assert.equal(quote.source.source, undefined)
    assert.equal(quote.data.bid, '189.10')
    assert.equal(h.sockets.length, 1)
    await h.stream.close()
})

test('a subscription to quotes of accounts "all" or the Paper account id is sent as named', async () => {
    const h = harness(
        {
            subscriptions: [
                { channels: ['quotes'], symbols: ['AAPL'], accounts: 'all' },
                {
                    channels: ['quotes'],
                    symbols: ['MSFT'],
                    accounts: ['paper1'],
                },
            ],
        },
        marketOnly,
    )
    await settle()
    assert.equal(h.sockets.length, 1)
    marketHello(h)
    await settle()

    const subscribes = h.sockets[0]!.commands('subscribe')
    assert.equal(subscribes.length, 2)
    assert.equal(subscribes[0]!.accounts, 'all')
    assert.deepEqual(subscribes[1]!.accounts, ['paper1'])
    await h.stream.close()
})

test('a sources-only subscription on a market-only session sends no accounts and no symbols', async () => {
    const h = harness(
        { subscriptions: [{ channels: ['quotes'], sources: ['massive'] }] },
        marketOnly,
    )
    await settle()
    assert.equal(h.sockets.length, 1)
    marketHello(h)
    await settle()
    assert.deepEqual(h.sockets[0]!.sent[0], {
        op: 'subscribe',
        id: 's1',
        channels: ['quotes'],
        sources: ['massive'],
    })

    h.sockets[0]!.say({
        type: 'quote',
        ts: '2026-01-02T15:04:06Z',
        subscriptions: ['sub_1'],
        source: { source: 'massive' },
        data: {
            symbol: 'AAPL',
            asset_class: 'us_equity',
            bid: '189.10',
            ask: '189.12',
            last: '189.11',
            mark: null,
            quoted_at: '2026-01-02T15:04:05Z',
            status: 'realtime',
        },
    })
    await settle()

    const quote = h.of('quote')[0]!

    if (quote.type !== 'quote') {
        assert.fail('a quote')
    }

    assert.equal(quote.source.source, 'massive')
    assert.equal(quote.source.connectionAccountId, undefined)
    await h.stream.close()
})

test('orders or positions without a trading endpoint end the stream at once with a clear error, even beside a running quote subscription', async () => {
    const only = harness({ subscriptions: [ORDERS] }, marketOnly)
    const error = await only.finished
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.endpoint, 'trading')
    assert.match(error.message, /no trading endpoint/)
    assert.match(error.message, /stream:trading/)
    assert.match(error.message, /Paper account carries quotes only/)
    assert.doesNotMatch(error.message, /cannot stream|accounts is empty/)
    assert.equal(only.sockets.length, 0)

    const mixed = harness({ subscriptions: [QUOTES, ORDERS] }, marketOnly)
    await settle()
    mixed.hello(mixed.sockets[0]!)
    const mixedError = await mixed.finished
    assert.ok(mixedError instanceof StreamClosedError)
    assert.equal(mixedError.endpoint, 'trading')
    assert.equal(
        mixed
            .of('stream.closed')
            .some(event => 'cause' in event && event.cause === 'no-scope'),
        true,
    )
})

test('no ticket is ever in a message or an event the stream itself writes', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(4403)
    const error = (await h.finished) as Error
    const written = JSON.stringify([
        error.message,
        h.events.map(event => ('reason' in event ? event.reason : '')),
    ])
    assert.ok(!written.includes('ticket-'))
})

// ----------------------------------------------------------------------------------------------- slow consumers

test('a slow consumer sees the latest quote of a symbol, not a backlog', async () => {
    const h = harness({ subscriptions: [QUOTES], maxQueue: 10 })
    const iterator = h.stream[Symbol.asyncIterator]()
    await settle()
    h.hello(h.sockets[0]!)

    for (let n = 1; n <= 50; n++) {
        h.sockets[0]!.say({
            type: 'quote',
            ts: 't',
            subscriptions: [],
            source: { source: 'massive' },
            data: { symbol: 'AAPL', bid: String(n), ask: null, last: null },
        })
    }

    await settle()
    const seen: StreamEvent[] = []

    for (let n = 0; n < 3; n++) {
        seen.push((await iterator.next()).value as StreamEvent)
    }

    assert.deepEqual(
        seen.map(event => event.type),
        ['hello', 'stream.connected', 'quote'],
    )
    assert.equal((seen[2] as { data: { bid: string } }).data.bid, '50')
    await h.stream.close()
})

test('when orders pile up beyond the bound the unread data is dropped, a gap is reported, and the endpoint reconnects', async () => {
    const h = harness({ subscriptions: [ORDERS], maxQueue: 3 })
    const iterator = h.stream[Symbol.asyncIterator]()
    await settle()
    h.hello(h.sockets[0]!)

    for (let n = 1; n <= 5; n++) {
        h.sockets[0]!.say({
            type: 'order',
            ts: 't',
            seq: n,
            data: { id: `o${n}`, symbol: 'AAPL', side: 'buy' },
        })
    }

    await settle()
    assert.ok(
        h.sockets[0]!.closedWith,
        'the socket is dropped to be reconnected',
    )
    await h.clock.advance(1500)
    assert.equal(h.sockets.length, 2)

    const types: string[] = []

    for (let n = 0; n < 4; n++) {
        types.push(((await iterator.next()).value as StreamEvent).type)
    }

    assert.deepEqual(types, [
        'hello',
        'stream.connected',
        'stream.gap',
        'stream.reconnecting',
    ])
    await h.stream.close()
})

// ---------------------------------------------------------------------------------------------------- iteration

test('for await yields the events, break closes the stream, and a fatal close throws after the events before it', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    const seen: string[] = []

    queueMicrotask(() => undefined)
    const reading = (async () => {
        for await (const event of h.stream) {
            seen.push(event.type)

            if (event.type === 'stream.connected') {
                break
            }
        }
    })()
    await settle()
    h.hello(h.sockets[0]!)
    await reading

    assert.deepEqual(seen, ['hello', 'stream.connected'])
    assert.equal(h.sockets[0]!.closedWith?.[0], 1000)
    assert.equal(h.clock.pending, 0)

    const fatal = harness({ subscriptions: [QUOTES] })
    const types: string[] = []
    const failing = (async () => {
        for await (const event of fatal.stream) {
            types.push(event.type)
        }
    })()
    await settle()
    fatal.hello(fatal.sockets[0]!)
    fatal.sockets[0]!.drop(4403)
    await assert.rejects(failing, StreamClosedError)
    assert.deepEqual(types, ['hello', 'stream.connected', 'stream.closed'])
})

test('a listener that throws does not stop the stream', async () => {
    const thrown: unknown[] = []
    const h = harness({
        subscriptions: [QUOTES],
        onListenerError: error => thrown.push(error),
    })

    h.stream.on('hello', () => {
        throw new Error('listener bug')
    })
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    assert.equal(h.of('stream.connected').length, 1)
    assert.equal(thrown.length, 1)
    await h.stream.close()
})

test('bad subscriptions are refused at once', () => {
    const h = harness({})
    assert.throws(
        () => h.stream.subscribe({ channels: ['quotes'] }),
        InvalidArgumentError,
    )
    assert.throws(
        () => h.stream.subscribe({ channels: [] }),
        InvalidArgumentError,
    )
    assert.throws(
        () =>
            h.stream.subscribe({
                channels: ['bars' as 'quotes'],
                symbols: ['A'],
            }),
        InvalidArgumentError,
    )
    void h.stream.close()
})

test('client.stream() opens its sessions through the client, and the environment never names the gateway', async () => {
    const gatewayBefore = process.env.TRADERSPOST_GATEWAY_URL
    process.env.TRADERSPOST_GATEWAY_URL = 'wss://stray.example:1'
    const calls: string[] = []
    const sockets: FakeSocket[] = []
    const clock = new FakeClock()

    class Recorded extends FakeSocket {
        constructor(url: string, protocols?: string | string[]) {
            super(url, protocols, undefined)
            sockets.push(this)
        }
    }

    const client = createClient({
        token: 'tp_test',
        baseUrl: 'https://api.example',
        fetch: async (input, init) => {
            calls.push(`${init?.method} ${String(input)}`)
            const endpoint = {
                url: 'wss://stream.example/market',
                ticket: 'abc',
                expires_at: '2026-01-02T15:05:05Z',
            }

            return new Response(
                JSON.stringify({
                    subprotocol: 'traderspost.v1',
                    endpoints: { market: endpoint },
                    accounts: [],
                    limits: {
                        max_connections: 2,
                        max_subscriptions: 25,
                        max_symbols: 100,
                        max_message_bytes: 16384,
                    },
                }),
                {
                    status: 201,
                    headers: { 'content-type': 'application/json' },
                },
            )
        },
    })
    const stream = client.stream({
        subscriptions: [QUOTES],
        clock,
        webSocket: Recorded as unknown as WebSocketConstructor,
    })
    void stream.start()
    await settle()

    assert.deepEqual(calls, ['POST https://api.example/v1/streaming/sessions'])
    assert.deepEqual(sockets[0]!.protocols, ['traderspost.v1', 'ticket.abc'])
    assert.equal(sockets[0]!.url, 'wss://stream.example/market')
    await stream.close()

    if (gatewayBefore === undefined) delete process.env.TRADERSPOST_GATEWAY_URL
    else process.env.TRADERSPOST_GATEWAY_URL = gatewayBefore
})

test('the gatewayUrl of the client is the default gateway of its streams, and the stream option wins', async () => {
    for (const [streamGateway, expected] of [
        [undefined, 'wss://client-gateway.example:1/market'],
        [
            'wss://stream-gateway.example:2',
            'wss://stream-gateway.example:2/market',
        ],
    ] as const) {
        const sockets: FakeSocket[] = []

        class Recorded extends FakeSocket {
            constructor(url: string, protocols?: string | string[]) {
                super(url, protocols, undefined)
                sockets.push(this)
            }
        }

        const client = createClient({
            token: 't',
            baseUrl: 'https://api.example',
            gatewayUrl: 'wss://client-gateway.example:1',
            fetch: async () =>
                new Response(
                    JSON.stringify({
                        subprotocol: 'traderspost.v1',
                        endpoints: {
                            market: {
                                url: 'wss://stream.example/market',
                                ticket: 'abc',
                                expires_at: '2026-01-02T15:05:05Z',
                            },
                        },
                        accounts: [],
                        limits: {
                            max_connections: 2,
                            max_subscriptions: 25,
                            max_symbols: 100,
                            max_message_bytes: 16384,
                        },
                    }),
                    {
                        status: 201,
                        headers: { 'content-type': 'application/json' },
                    },
                ),
        })
        const stream = client.stream({
            subscriptions: [QUOTES],
            clock: new FakeClock(),
            webSocket: Recorded as unknown as WebSocketConstructor,
            ...(streamGateway === undefined
                ? {}
                : { gatewayUrl: streamGateway }),
        })

        void stream.start()
        await settle()
        assert.equal(sockets[0]!.url, expected)
        await stream.close()
    }
})

// ---------------------------------------------------------------------------------------- real sockets (a gateway)

interface Gateway {
    port: number
    connections: {
        endpoint: string
        via: 'header' | 'subprotocol'
        ticket: string | undefined
    }[]
    refuse(count: number): void
    close(): Promise<void>
}

async function gateway(): Promise<Gateway> {
    let refusals = 0
    const server: Server = createServer()
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols =>
            protocols.has('traderspost.v1') ? 'traderspost.v1' : false,
    })
    const fake: Gateway = {
        port: 0,
        connections: [],
        refuse: count => void (refusals = count),
        close: async () => {
            wss.clients.forEach(client => client.terminate())
            wss.close()
            await new Promise(resolve => server.close(resolve))
        },
    }

    server.on('upgrade', (request, socket, head) => {
        if (refusals > 0) {
            refusals--
            socket.write(
                'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n',
            )
            socket.destroy()

            return
        }

        const protocols = String(
            request.headers['sec-websocket-protocol'] ?? '',
        )
            .split(',')
            .map(protocol => protocol.trim())
        const header = /^Bearer (.+)$/.exec(
            request.headers.authorization ?? '',
        )?.[1]
        const viaProtocol = protocols
            .find(protocol => protocol.startsWith('ticket.'))
            ?.slice(7)
        const endpoint = String(request.url).split('/').pop()!

        wss.handleUpgrade(request, socket, head, ws => {
            fake.connections.push({
                endpoint,
                via: header === undefined ? 'subprotocol' : 'header',
                ticket: header ?? viaProtocol,
            })
            ws.send(
                JSON.stringify({
                    type: 'hello',
                    ts: 't',
                    protocol: 'traderspost.stream.v1',
                    session_id: 'ses_real',
                    expires_at: new Date(Date.now() + 900_000).toISOString(),
                    heartbeat_interval_ms: 25000,
                    limits: {},
                    accounts: [],
                }),
            )
            ws.on('message', raw => {
                const command = JSON.parse(String(raw)) as {
                    op: string
                    id: string
                }

                if (command.op === 'subscribe') {
                    ws.send(
                        JSON.stringify({
                            type: 'subscribed',
                            id: command.id,
                            subscription_id: 'sub_real',
                        }),
                    )
                    ws.send(
                        JSON.stringify({
                            type: 'quote',
                            ts: 't',
                            subscriptions: ['sub_real'],
                            source: { source: 'massive' },
                            data: {
                                symbol: 'AAPL',
                                bid: '1.5',
                                ask: '1.6',
                                last: null,
                            },
                        }),
                    )
                } else if (command.op === 'ping') {
                    ws.send(JSON.stringify({ type: 'pong', id: command.id }))
                }
            })
        })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    fake.port = (server.address() as AddressInfo).port

    return fake
}

function clientFor(gw: Gateway) {
    return createClient({
        token: 'tp_test',
        baseUrl: 'http://127.0.0.1:9',
        fetch: async () => {
            const endpoint = (name: string) => ({
                url: `ws://127.0.0.1:${gw.port}/stream/${name}`,
                ticket: `real-${name}-${Math.random().toString(16).slice(2)}`,
                expires_at: '2026-01-02T15:05:05Z',
            })

            return new Response(
                JSON.stringify({
                    subprotocol: 'traderspost.v1',
                    endpoints: {
                        market: endpoint('market'),
                        trading: endpoint('trading'),
                    },
                    accounts: [],
                    limits: {
                        max_connections: 2,
                        max_subscriptions: 25,
                        max_symbols: 100,
                        max_message_bytes: 16384,
                    },
                }),
                {
                    status: 201,
                    headers: { 'content-type': 'application/json' },
                },
            )
        },
    })
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
    const until = Date.now() + 5000

    while (!condition()) {
        assert.ok(Date.now() < until, `timed out waiting for ${what}`)
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

test('the default WebSocket of this runtime streams quotes: the global one on Node 22 (ticket as a subprotocol), else ws (ticket as a header)', async () => {
    const gw = await gateway()
    const stream = clientFor(gw).stream({ subscriptions: [QUOTES] })

    try {
        const events: string[] = []

        for await (const event of stream) {
            events.push(event.type)

            if (event.type === 'quote') {
                assert.equal(event.data.bid, '1.5')
                break
            }
        }

        assert.deepEqual(events, [
            'hello',
            'stream.connected',
            'subscribed',
            'quote',
        ])
        assert.equal(
            gw.connections[0]!.via,
            typeof (globalThis as { WebSocket?: unknown }).WebSocket ===
                'function'
                ? 'subprotocol'
                : 'header',
        )
        assert.match(gw.connections[0]!.ticket ?? '', /^real-market-/)
    } finally {
        await stream.close()
        await gw.close()
    }
})

test('with the ws package, a refused handshake shows its Retry-After and the stream waits that long before it connects', async () => {
    const gw = await gateway()
    gw.refuse(1)
    const clock = new FakeClock()
    const stream = clientFor(gw).stream({
        subscriptions: [QUOTES],
        webSocket: WS as unknown as WebSocketConstructor,
        clock,
        random: () => 0,
    })
    const events: StreamEvent[] = []
    stream.on('*', event => events.push(event))
    void stream.start()

    try {
        await waitFor(
            () => events.some(event => event.type === 'stream.reconnecting'),
            'the refusal',
        )
        const reconnecting = events.find(
            event => event.type === 'stream.reconnecting',
        )

        assert.ok(reconnecting?.type === 'stream.reconnecting')
        assert.equal(reconnecting.delayMs, 2000, 'Retry-After: 2')
        assert.match(reconnecting.error?.message ?? '', /HTTP 503/)

        await clock.advance(2000)
        await waitFor(
            () => events.some(event => event.type === 'stream.connected'),
            'the connection',
        )
        assert.equal(gw.connections.length, 1)
    } finally {
        await stream.close()
        await gw.close()
    }
})

test('orders, positions and snapshots are the REST models: camelCase, Date times, decimals as strings, an open status', async () => {
    const h = harness({ subscriptions: [ORDERS] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'order',
        ts: '2026-01-02T15:04:06Z',
        seq: 1,
        event: 'filled',
        data: {
            id: 'o1',
            symbol: 'AAPL',
            side: 'buy',
            status: 'brand_new_status',
            quantity: '0.123456789',
            filled_quantity: '0',
            limit_price: '100.05',
            created_at: '2026-01-02T15:04:05Z',
            filled_at: null,
        },
        fill: { execution_id: 'x1', quantity: '0.1', price: '100.05' },
    })
    h.sockets[0]!.say({
        type: 'position',
        ts: '2026-01-02T15:04:07Z',
        seq: 2,
        data: {
            symbol: 'AAPL',
            asset_class: 'us_equity',
            side: 'long',
            quantity: '1.5',
            closed: false,
            average_entry_price: null,
        },
    })
    h.sockets[0]!.say({
        type: 'snapshot',
        ts: '2026-01-02T15:04:08Z',
        stream: 'positions',
        seq: 3,
        as_of: '2026-01-02T15:04:08Z',
        subscription_id: 'sub_1',
        connection_account_id: 'a1',
        data: [
            {
                symbol: 'MSFT',
                asset_class: 'us_equity',
                side: 'short',
                quantity: '-2',
                average_entry_price: '1',
                unrealized_pl: '0',
                market_value: '-2',
            },
        ],
    })
    h.sockets[0]!.say({
        type: 'snapshot',
        ts: '2026-01-02T15:04:09Z',
        stream: 'future',
        seq: 4,
        data: [],
    })
    await settle()

    const order = h.of('order')[0]!
    const position = h.of('position')[0]!
    const snapshot = h.of('snapshot')[0]!

    if (
        order.type !== 'order' ||
        position.type !== 'position' ||
        snapshot.type !== 'snapshot'
    ) {
        assert.fail('the messages')
    }

    assert.equal(order.order.quantity, '0.123456789')
    assert.equal(order.order.filledQuantity, '0')
    assert.equal(order.order.limitPrice, '100.05')
    assert.equal(order.order.status, 'brand_new_status')
    assert.ok(order.order.createdAt instanceof Date)
    assert.equal(order.order.filledAt, null)
    assert.equal(order.event, 'filled')
    assert.deepEqual(order.fill, {
        executionId: 'x1',
        quantity: '0.1',
        price: '100.05',
    })
    assert.equal(position.position.averageEntryPrice, null)
    assert.equal(position.position.closed, false)
    assert.equal(position.position.assetClass, 'us_equity')
    assert.ok(snapshot.asOf instanceof Date)
    assert.equal(snapshot.subscriptionId, 'sub_1')
    assert.equal(snapshot.stream, 'positions')
    assert.equal(
        (snapshot.data as { symbol: string; quantity: string }[])[0]?.quantity,
        '-2',
    )
    assert.equal(
        h.of('unknown').length,
        1,
        'a snapshot of a stream the SDK does not know is an unknown event',
    )
    await h.stream.close()
})

test('gatewayUrl replaces the scheme, host and port of each session address and keeps its path; http means ws and https means wss', async () => {
    const wss = harness({
        subscriptions: [QUOTES, ORDERS],
        gatewayUrl: 'wss://relay.internal:8443',
    })
    await settle()
    assert.deepEqual(wss.sockets.map(socket => socket.url).sort(), [
        'wss://relay.internal:8443/market',
        'wss://relay.internal:8443/trading',
    ])
    await wss.stream.close()

    for (const [given, scheme] of [
        ['http://127.0.0.1:9000', 'ws'],
        ['https://relay.internal/', 'wss'],
        ['ws://localhost:1', 'ws'],
    ] as const) {
        const h = harness({ subscriptions: [QUOTES], gatewayUrl: given })
        await settle()
        assert.equal(new URL(h.sockets[0]!.url).protocol, `${scheme}:`)
        assert.ok(
            h.sockets[0]!.url.endsWith('/market'),
            'the path of the session address is kept',
        )
        await h.stream.close()
    }
})

test('the path of gatewayUrl is a prefix of the stream path, as the path of baseUrl is for REST, and a trailing slash makes no double slash', async () => {
    for (const [given, prefix] of [
        ['wss://proxy.example/tp', '/tp'],
        ['wss://proxy.example/tp/', '/tp'],
        ['https://proxy.example/a/b//', '/a/b'],
        ['wss://proxy.example/', ''],
        ['wss://proxy.example', ''],
    ] as const) {
        const h = harness({
            subscriptions: [QUOTES, ORDERS],
            gatewayUrl: given,
        })
        await settle()
        assert.deepEqual(h.sockets.map(socket => socket.url).sort(), [
            `wss://proxy.example${prefix}/market`,
            `wss://proxy.example${prefix}/trading`,
        ])
        await h.stream.close()
    }
})

test('gatewayUrl with a query, fragment, credentials or another scheme is a configuration error at once', () => {
    for (const bad of [
        'wss://relay.internal?x=1',
        'wss://relay.internal#x',
        'wss://user:pw@relay.internal',
        'ftp://relay.internal',
        'relay.internal',
        '',
    ]) {
        assert.throws(
            () => harness({ subscriptions: [QUOTES], gatewayUrl: bad }),
            ConfigurationError,
            bad,
        )
    }
})

test('webSocketOptions go to the constructor and send the ticket as a header', async () => {
    const custom = harness({
        subscriptions: [QUOTES],
        webSocketOptions: { ca: 'PEM', headers: { 'X-Mine': '1' } },
    })
    await settle()
    assert.deepEqual(custom.sockets[0]!.protocols, ['traderspost.v1'])
    assert.deepEqual(custom.sockets[0]!.options, {
        ca: 'PEM',
        headers: { 'X-Mine': '1', 'Authorization': 'Bearer market-ticket-1' },
    })
    await custom.stream.close()

    const sub = harness({
        subscriptions: [QUOTES],
        webSocketOptions: { ca: 'PEM' },
        ticketIn: 'subprotocol',
    })
    await settle()
    assert.deepEqual(sub.sockets[0]!.protocols, [
        'traderspost.v1',
        'ticket.market-ticket-1',
    ])
    assert.deepEqual(sub.sockets[0]!.options, { ca: 'PEM' })
    await sub.stream.close()
})

/** One frame of the shared set of real gateway frames (`contract/real-frames.json`, the same file in every SDK) and the facts every SDK asserts about it. */
interface SharedFrame {
    name: string
    endpoint: string
    frame: Record<string, unknown>
    expect: Record<string, unknown> & { type: string }
}

const sharedFrames = (): SharedFrame[] =>
    (
        JSON.parse(
            readFileSync(
                join(process.cwd(), 'test', 'real-frames.json'),
                'utf8',
            ),
        ) as { frames: SharedFrame[] }
    ).frames

/** The facts of a decoded event, in the words of the shared expectations (the wire's snake_case names, the same list in every SDK). */
function factsOf(event: StreamEvent): Record<string, unknown> {
    switch (event.type) {
        case 'hello':
            return {
                type: event.type,
                heartbeat_interval_ms: event.heartbeatIntervalMs,
                accounts: event.accounts.length,
            }
        case 'subscribed':
            return {
                type: event.type,
                subscription_id: event.subscriptionId,
            }
        case 'snapshot':
            return {
                type: event.type,
                stream: event.stream,
                seq: event.seq,
                reason: event.reason,
                part: event.part,
                parts: event.parts,
                items: event.data.length,
                symbol: event.data[0]!.symbol,
            }
        case 'order':
            return {
                type: event.type,
                event: event.event,
                seq: event.seq,
                id: event.order.id,
                status: event.order.status,
                symbol: event.order.symbol,
                quantity: event.order.quantity,
                filled_quantity: event.order.filledQuantity,
                fill_price: event.fill?.price ?? null,
            }
        case 'position':
            return {
                type: event.type,
                seq: event.seq,
                symbol: event.position.symbol,
                side: event.position.side,
                closed: event.position.closed,
                quantity: event.position.quantity,
                average_entry_price: event.position.averageEntryPrice,
            }
        case 'quote':
            return {
                type: event.type,
                symbol: event.data.symbol,
                bid: event.data.bid,
                ask: event.data.ask,
                broker_slug: event.source.brokerSlug,
            }
        case 'account.status':
            return {
                type: event.type,
                state: event.state,
                channel: event.channel,
            }
        case 'error':
            return {
                type: event.type,
                code: event.code,
                message: event.message,
            }
        default:
            return assert.fail(`a real frame was read as ${event.type}`)
    }
}

test('every real gateway frame (the shared set) is read as its own type with the facts every SDK asserts', async () => {
    const shared = sharedFrames()
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    const own = h.events.length

    for (const entry of shared) {
        h.sockets[0]!.say(entry.frame)
    }

    await settle()
    assert.equal(
        h.of('unknown').length,
        0,
        'no real frame falls through undecoded',
    )

    const read = h.events
        .slice(own)
        .filter(event => event.type !== 'stream.connected')
    assert.equal(
        read.length,
        shared.length,
        'every frame came out as one event',
    )

    shared.forEach((entry, index) => {
        assert.deepEqual(factsOf(read[index]!), entry.expect, entry.name)
    })

    // What the facts leave out: the typed values (dates, the account of the envelope) of the orders, snapshots and quotes.
    for (const event of read) {
        if (event.type === 'order') {
            assert.ok(event.order.createdAt instanceof Date)
            assert.ok(event.ts instanceof Date)
            assert.equal(event.brokerSlug, 'alpaca')
        }

        if (event.type === 'snapshot' && event.stream === 'orders') {
            assert.ok(event.data[0]!.createdAt instanceof Date)
            assert.ok(event.asOf instanceof Date)
        }

        if (event.type === 'quote') {
            assert.ok(event.data.quotedAt instanceof Date)
        }
    }

    await h.stream.close()
})

test('an order or position message without the `data` of the wire is kept as an unknown event', async () => {
    const h = harness({ subscriptions: [ORDERS] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'order',
        ts: '2026-01-02T15:04:06Z',
        seq: 1,
        event: 'created',
        order: { id: 'x' },
    })
    h.sockets[0]!.say({
        type: 'position',
        ts: '2026-01-02T15:04:06Z',
        seq: 2,
        position: { symbol: 'AAPL' },
    })
    await settle()
    assert.equal(h.of('unknown').length, 2)
    assert.equal(h.of('order').length, 0)
    await h.stream.close()
})

test('a session that ends within the renewal lead is renewed at half its life, never in a tight loop', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!, 'ses_1', 100_000)

    await h.clock.advance(49_000)
    assert.equal(h.sessions(), 1)

    await h.clock.advance(1_000)
    assert.equal(h.sessions(), 2)
    await h.stream.close()
})

test('a session that has already ended is renewed after ten seconds, not at once', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!, 'ses_1', -60_000)

    await h.clock.advance(9_000)
    assert.equal(h.sessions(), 1)

    await h.clock.advance(1_000)
    assert.equal(h.sessions(), 2)
    await h.stream.close()
})

test('subscribe() right after start(), before the WebSocket is resolved, connects once', async () => {
    const h = harness()
    h.stream.subscribe(QUOTES)
    await settle()
    await h.clock.advance(5_000)

    assert.equal(h.of('stream.reconnecting').length, 0)
    assert.equal(h.sessions(), 1)
    assert.equal(h.sockets.length, 1)

    h.hello(h.sockets[0]!)
    assert.equal(h.sockets[0]!.commands('subscribe').length, 1)
    await h.stream.close()
})

test('an unsubscribe before the subscribed answer is sent when the answer arrives', async () => {
    const h = harness()
    const subscription = h.stream.subscribe(QUOTES)
    await settle()
    h.hello(h.sockets[0]!)
    subscription.unsubscribe()

    assert.equal(h.sockets[0]!.commands('unsubscribe').length, 0)
    h.sockets[0]!.say({
        type: 'subscribed',
        id: h.sockets[0]!.commands('subscribe')[0]!.id,
        subscription_id: 'sub_1',
    })

    assert.deepEqual(
        h.sockets[0]!.commands('unsubscribe').map(c => c.subscription_id),
        ['sub_1'],
    )
    await h.stream.close()
})

test('subscribe() after the socket opens and before hello is sent once', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.stream.subscribe({ channels: ['quotes'], symbols: ['MSFT'] })

    assert.equal(h.sockets[0]!.commands('subscribe').length, 0)
    h.hello(h.sockets[0]!)

    assert.deepEqual(
        h.sockets[0]!.commands('subscribe').map(c => c.symbols),
        [['AAPL'], ['MSFT']],
    )
    await h.stream.close()
})

test('a subscribe() from a listener of hello is sent once', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    h.stream.on('stream.connected', () => {
        h.stream.subscribe({ channels: ['quotes'], symbols: ['MSFT'] })
    })
    await settle()
    h.hello(h.sockets[0]!)

    assert.deepEqual(
        h.sockets[0]!.commands('subscribe').map(c => c.symbols),
        [['AAPL'], ['MSFT']],
    )
    await h.stream.close()
})

// ------------------------------------------------------------------------------------- refused subscriptions and tokens

const refusal = (id: string, code = 'not_found') => ({
    type: 'error',
    ts: 't',
    id,
    code,
    message: 'Unknown account.',
})

test('a subscription the server refuses, with no other one, ends the stream with an error that names it', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    h.sockets[0]!.say(refusal('s1'))
    await settle()

    const error = await h.finished
    assert.ok(error instanceof StreamSubscriptionRefusedError)
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.subscriptionId, 1)
    assert.equal(error.code, 'not_found')
    assert.deepEqual(error.channels, ['quotes'])
    assert.match(
        error.message,
        /subscription 1 \(quotes of AAPL\): Unknown account/,
    )
    assert.equal(h.of('error').length, 1, 'the frame is still delivered')
    assert.equal(h.sockets[0]!.closedWith?.[0], 1000)
    await h.clock.advance(120_000)
    assert.equal(h.sockets.length, 1, 'no reconnect')
})

test('a refusal is only a message while another subscription is accepted or waiting', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    await settle()
    const market = h.sockets.find(socket => socket.url.endsWith('/market'))!
    const trading = h.sockets.find(socket => socket.url.endsWith('/trading'))!
    h.hello(market)
    await settle()
    // The trading subscription is still waiting: its socket has not said hello.
    market.say(refusal('s1'))
    await settle()
    assert.equal(h.of('error').length, 1)
    assert.equal(h.of('stream.closed').length, 0)

    h.hello(trading, 'ses_2')
    await settle()
    trading.say({ type: 'subscribed', id: 's1', subscription_id: 'sub_1' })
    await settle()
    assert.equal(h.of('stream.closed').length, 0)
    await h.stream.close()
})

test('the last of two subscriptions refused ends the stream and both endpoints', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS] })
    await settle()
    const market = h.sockets.find(socket => socket.url.endsWith('/market'))!
    const trading = h.sockets.find(socket => socket.url.endsWith('/trading'))!
    h.hello(market)
    h.hello(trading, 'ses_2')
    await settle()
    market.say(refusal('s1'))
    trading.say(refusal('s1', 'insufficient_scope'))
    await settle()

    const error = await h.finished
    assert.ok(error instanceof StreamSubscriptionRefusedError)
    assert.equal(error.subscriptionId, 2)
    assert.equal(error.endpoint, 'trading')
    assert.ok(market.closedWith !== undefined)
})

test('an error that does not answer a subscribe, or answers a withdrawn one, ends nothing', async () => {
    const h = harness({})
    await settle()
    const subscription = h.stream.subscribe(QUOTES)
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    subscription.unsubscribe()
    h.sockets[0]!.say(refusal('s1'))
    h.sockets[0]!.say(refusal('y9', 'limit_exceeded'))
    await settle()

    assert.equal(h.of('stream.closed').length, 0)
    await h.stream.close()
})

test('the loop yields the refusal and then throws it', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    const seen: string[] = []
    const loop = (async () => {
        for await (const event of h.stream) seen.push(event.type)
    })()
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    h.sockets[0]!.say(refusal('s1'))

    await assert.rejects(loop, StreamSubscriptionRefusedError)
    assert.ok(seen.includes('error'))
})

test('a token provider that fails before the stream was ever connected ends it, with nothing sent', async () => {
    let calls = 0
    let posts = 0
    const client = createClient({
        baseUrl: 'http://127.0.0.1:9',
        tokenProvider: () => {
            calls++
            throw new Error('signed out')
        },
        fetch: async () => {
            posts++

            return new Response('{}')
        },
    })
    const clock = new FakeClock()
    const stream = client.stream({
        subscriptions: [QUOTES],
        clock,
        random: () => 0,
        webSocket: FakeSocket as unknown as WebSocketConstructor,
    })
    const finished = stream.start().then(
        () => undefined,
        (error: unknown) => error,
    )

    await clock.advance(10_000)

    assert.ok((await finished) instanceof ConfigurationError)
    assert.equal(calls, 1)
    assert.equal(posts, 0, 'nothing was sent')
})

test('after the stream has connected, a failing token provider is retried with the back-off at a renewal and at a reconnect', async () => {
    let fail = 0
    const h = harness(
        { subscriptions: [QUOTES] },
        async n => {
            if (fail > 0) {
                fail--
                throw new ConfigurationError('The token provider failed.')
            }

            return sessionOf(n)
        },
        true,
    )
    await settle()
    h.hello(h.sockets[0]!, 'a', 900_000)
    await settle()
    fail = 2
    await h.clock.advance(720_500)
    assert.equal(h.of('stream.renewal_failed').length, 1)
    await h.clock.advance(1_000)
    assert.equal(h.of('stream.renewal_failed').length, 2)
    await h.clock.advance(3_000)
    assert.equal(
        h.sockets[0]!.commands('reauthorize').length,
        1,
        'asked again until it answered',
    )

    fail = 2
    h.sockets[0]!.drop(1006)
    await h.clock.advance(20_000)
    assert.equal(h.sockets.length, 2, 'reconnected')
    await h.stream.close()
})
