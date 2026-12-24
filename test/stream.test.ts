import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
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
    StreamUnavailableError,
    StreamSubscriptionRefusedError,
    createClient,
    type ClosedEvent,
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

    /** Runs the timers that are due now, without those they schedule: one turn of an event loop that was busy. */
    fireDue(): void {
        for (const [id, timer] of [...this.timers]) {
            if (timer.at <= this.time) {
                this.timers.delete(id)
                timer.run()
            }
        }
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

test('close 4410 with nothing subscribed stops the endpoint without an error', async () => {
    const h = harness()
    const quotes = h.stream.subscribe(QUOTES)
    await settle()
    h.hello(h.sockets[0]!)
    quotes.unsubscribe()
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

test('close 4410 reconnects while a subscription is live', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(4410)
    await h.clock.advance(5_000)

    assert.equal(h.sockets.length, 2)
    assert.equal(h.of('stream.closed').length, 0)

    h.hello(h.sockets[1]!)
    assert.equal(
        h.sockets[1]!.sent.filter(command => command['op'] === 'subscribe')
            .length,
        1,
    )
    await h.stream.close()
})

test('a subscription made by the listener of an idle close opens that endpoint again', async () => {
    const h = harness({ subscriptions: [ORDERS] })
    await settle()
    const quotes = h.stream.subscribe(QUOTES)
    await settle()
    const markets = () =>
        h.sockets.filter(socket => socket.url.endsWith('/market'))
    h.hello(markets()[0]!)
    h.stream.on('stream.closed', () => {
        h.stream.subscribe(QUOTES)
    })
    quotes.unsubscribe()
    markets()[0]!.drop(4410)
    await settle()

    assert.equal(markets().length, 2)
    await h.stream.close()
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
        reason: 'going_away',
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
        reason: 'going_away',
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

test('a session answer without endpoints is asked for again, never a raw TypeError', async () => {
    for (const answer of [null, {}, { endpoints: null }]) {
        const h = harness({ subscriptions: [QUOTES] }, async n =>
            n === 1 ? (answer as unknown as StreamingSession) : sessionOf(n),
        )
        await settle()
        assert.equal(h.sockets.length, 0)
        const [reconnecting] = h.of('stream.reconnecting') as {
            error?: unknown
        }[]
        assert.ok(reconnecting.error instanceof ApiError)
        assert.equal(reconnecting.error.code, 'unexpected_response')
        await h.clock.advance(1000)
        assert.equal(h.sockets.length, 1)
        await h.stream.close()
        assert.equal(await h.finished, undefined)
    }
})

test('a message over 1 MiB is never read: ws is told the limit, and any other socket is dropped and reconnected', async () => {
    const h = harness({ subscriptions: [QUOTES], ticketIn: 'header' })
    await settle()
    assert.equal(
        (h.sockets[0].options as { maxPayload?: number }).maxPayload,
        1 << 20,
    )
    h.hello(h.sockets[0])
    h.sockets[0].say(JSON.stringify({ type: 'huge' }).padEnd((1 << 20) + 1))
    await settle()
    assert.equal(h.of('unknown').length, 0)
    assert.equal(h.sockets[0].closedWith?.[0], 4000)
    assert.equal(h.of('stream.reconnecting').length, 1)
    await h.stream.close()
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

test('a quotes subscription needs symbols, with sources too', () => {
    for (const symbols of [undefined, []]) {
        assert.throws(
            () =>
                harness({
                    subscriptions: [
                        {
                            channels: ['quotes'],
                            sources: ['massive'],
                            symbols,
                        },
                    ],
                }),
            {
                name: 'InvalidArgumentError',
                message: 'A quotes subscription needs symbols.',
            },
        )
    }
})

test('a sources-only subscription on a market-only session sends no accounts', async () => {
    const h = harness(
        {
            subscriptions: [
                {
                    channels: ['quotes'],
                    symbols: ['AAPL'],
                    sources: ['massive'],
                },
            ],
        },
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
        symbols: ['AAPL'],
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

test('subscribing on a running stream to an endpoint the session lacks ends that endpoint only', async () => {
    const h = harness({ subscriptions: [QUOTES] }, marketOnly)
    await settle()
    h.hello(h.sockets[0]!)

    h.stream.subscribe(ORDERS)
    await settle()

    const closed = h.of('stream.closed') as {
        endpoint: string
        cause: string
        error?: unknown
    }[]
    assert.equal(closed.length, 1)
    assert.equal(closed[0]!.endpoint, 'trading')
    assert.equal(closed[0]!.cause, 'no-scope')
    assert.ok(closed[0]!.error instanceof StreamClosedError)
    assert.equal(h.sockets[0]!.closedWith, undefined)
    assert.equal(h.of('stream.reconnecting').length, 0)

    // The stream goes on, and takes another subscription of the live endpoint.
    h.stream.subscribe({ channels: ['quotes'], symbols: ['MSFT'] })
    assert.equal(h.sockets[0]!.commands('subscribe').length, 2)
    await h.stream.close()
    assert.equal(await h.finished, undefined)
})

test('an added endpoint the session lacks ends the stream when nothing else is subscribed', async () => {
    const h = harness({}, marketOnly)
    h.stream.subscribe(ORDERS)
    const error = await h.finished
    assert.ok(error instanceof StreamClosedError)
    assert.equal(error.endpoint, 'trading')
})

test('subscribe() from a listener of a close that ends the stream is refused, never accepted and dropped', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    let refused: unknown
    h.stream.on('stream.closed', () => {
        try {
            h.stream.subscribe(ORDERS)
        } catch (error) {
            refused = error
        }
    })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.drop(4403)
    assert.ok((await h.finished) instanceof StreamClosedError)
    assert.match((refused as Error | undefined)?.message ?? '', /has ended/)
})

for (const [name, option] of [
    ['webSocketOptions', { webSocketOptions: { ca: 'PEM' } }],
    ["ticketIn 'header'", { ticketIn: 'header' }],
] as const) {
    test(`${name} without a webSocket is not given to a global WebSocket, which drops it and the ticket`, async () => {
        const holder = globalThis as { WebSocket?: unknown }
        const original = holder.WebSocket
        const versions = process.versions as unknown as Record<string, unknown>
        let made = 0

        // A runtime that is not Node.js itself takes its global WebSocket first.
        Object.defineProperty(versions, 'bun', {
            value: '1',
            configurable: true,
        })
        holder.WebSocket = class {
            constructor() {
                made++
                throw new Error('the global WebSocket cannot send the ticket')
            }
        }

        const session = sessionOf(1)
        session.endpoints.market!.url = 'ws://127.0.0.1:1/market'
        const stream = createStream(async () => session, {
            subscriptions: [QUOTES],
            ...option,
        })

        try {
            const reconnecting = new Promise(resolve =>
                stream.on('stream.reconnecting', resolve),
            )
            void stream.start()
            await reconnecting
            assert.equal(made, 0)
        } finally {
            await stream.close()
            holder.WebSocket = original
            delete versions.bun
        }
    })
}

test('gatewayUrl without a port does not keep the port of the session address', async () => {
    const h = harness(
        { subscriptions: [QUOTES], gatewayUrl: 'wss://relay.internal' },
        async n => {
            const session = sessionOf(n)
            session.endpoints.market!.url = 'wss://stream.example:8443/market'

            return session
        },
    )
    await settle()
    assert.equal(h.sockets[0]!.url, 'wss://relay.internal/market')
    await h.stream.close()
})

test('a goodbye never makes the wait shorter than the back-off of the attempt', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()

    for (let n = 0; n < 4; n++) {
        h.hello(h.sockets[n]!)
        h.sockets[n]!.say({
            type: 'goodbye',
            reason: 'going_away',
            reconnect_after_ms: 1000,
        })
        h.sockets[n]!.drop(4503)
        await h.clock.advance(10_000)
    }

    assert.deepEqual(
        h
            .of('stream.reconnecting')
            .map(event => (event as { delayMs: number }).delayMs),
        [1000, 2000, 4000, 8000],
    )
    await h.stream.close()
})

test('a slow reader that reconnects after a long connection starts again from the first wait', async () => {
    const h = harness({ subscriptions: [ORDERS], maxQueue: 3 }, undefined, true)
    h.stream[Symbol.asyncIterator]()
    await settle()

    for (let n = 0; n < 5; n++) {
        const socket = h.sockets[n]!
        h.hello(socket)
        await h.clock.advance(600_000)

        for (let seq = 1; seq <= 5; seq++) {
            socket.say({
                type: 'order',
                ts: 't',
                seq,
                data: { id: `o${seq}`, symbol: 'AAPL', side: 'buy' },
            })
        }

        await h.clock.advance(31_000)
    }

    assert.deepEqual(
        h
            .of('stream.reconnecting')
            .map(event => (event as { delayMs: number }).delayMs),
        [1000, 1000, 1000, 1000, 1000],
    )
    await h.stream.close()
})

test('the version of a changed grant is a number, as on the wire', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'access.changed',
        ts: '2026-01-02T15:04:06Z',
        added: [],
        removed: [],
        grant_version: 7,
    })

    const [changed] = h.of('access.changed')
    assert.ok(changed?.type === 'access.changed')
    const version: number | undefined = changed.grantVersion
    assert.equal(version, 7)
    await h.stream.close()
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

const quote = (subscriptions: string[], bid: string) => ({
    type: 'quote',
    ts: 't',
    subscriptions,
    source: { source: 'massive' },
    data: { symbol: 'AAPL', bid, ask: null, last: null },
})

test('quotes are conflated only between the same subscriptions, and never past a subscription event', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    const iterator = h.stream[Symbol.asyncIterator]()
    await settle()
    const socket = h.sockets[0]!
    h.hello(socket)
    socket.say({ type: 'subscribed', id: 's1', subscription_id: 'sub_1' })
    socket.say(quote(['sub_1'], '100'))
    socket.say({ type: 'subscribed', id: 's9', subscription_id: 'sub_2' })
    socket.say(quote(['sub_2'], '101'))
    socket.say(quote(['sub_1'], '102'))
    socket.say(quote(['sub_2'], '103'))
    socket.say({ type: 'unsubscribed', id: 'u1', subscription_id: 'sub_2' })
    socket.say(quote(['sub_1'], '104'))
    await settle()

    const seen: string[] = []

    for (let n = 0; n < 9; n++) {
        const event = (await iterator.next()).value as StreamEvent
        seen.push(
            event.type === 'quote'
                ? `${event.subscriptions.join()}:${event.data.bid}`
                : event.type,
        )
    }

    assert.deepEqual(seen, [
        'hello',
        'stream.connected',
        'subscribed',
        'sub_1:100',
        'subscribed',
        'sub_2:103',
        'sub_1:102',
        'unsubscribed',
        'sub_1:104',
    ])
    await h.stream.close()
})

test('a listener that rejects is reported, and an onListenerError that fails is no unhandled rejection', async t => {
    const unhandled: unknown[] = []
    const uncaught: string[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    t.after(() => process.off('unhandledRejection', onUnhandled))
    const queue = globalThis.queueMicrotask
    t.mock.method(globalThis, 'queueMicrotask', (run: () => void) =>
        queue(() => {
            try {
                run()
            } catch (error) {
                uncaught.push((error as Error).message)
            }
        }),
    )

    for (const handler of [
        undefined,
        () => {
            throw new Error('handler threw')
        },
        async () => {
            throw new Error('handler rejected')
        },
    ]) {
        const reported: string[] = []
        const h = harness({
            subscriptions: [QUOTES],
            onListenerError: error => {
                reported.push((error as Error).message)

                return handler?.() as void
            },
        })
        await settle()
        h.stream.on('hello', async () => {
            throw new Error('listener rejected')
        })
        h.hello(h.sockets[0]!)
        await settle()

        assert.deepEqual(reported, ['listener rejected'])
        await h.stream.close()
    }

    await settle()
    assert.deepEqual(unhandled, [])
    assert.deepEqual(uncaught, ['handler threw', 'handler rejected'])
})

test('a WebSocket that cannot be made is reported without what its constructor said', async () => {
    const h = harness({
        subscriptions: [QUOTES],
        webSocket: class {
            constructor(_url: string, protocols: string[]) {
                throw new SyntaxError(`bad protocol ${protocols.join()}`)
            }
        } as unknown as WebSocketConstructor,
    })
    await settle()

    const event = h.of('stream.reconnecting')[0]
    assert.ok(event)
    assert.doesNotMatch(inspect(event, { depth: 9 }), /ticket-1/)
    await h.stream.close()
})

for (const terminable of [true, false]) {
    test(`close() waits for the socket's close, ${terminable ? 'then terminates it' : 'briefly where nothing can terminate it'}`, async () => {
        const h = harness({ subscriptions: [QUOTES] })
        await settle()
        const socket = h.sockets[0]! as FakeSocket & {
            readyState?: number
            terminate?: () => void
        }
        let terminated = 0
        socket.readyState = 1

        if (terminable) {
            socket.terminate = () => {
                terminated++
            }
        }

        let closed = false
        void h.stream.close().then(() => {
            closed = true
        })
        await h.clock.advance(100)
        assert.equal(closed, false)

        await h.clock.advance(1000)
        assert.equal(closed, true)
        assert.equal(terminated, terminable ? 1 : 0)
        assert.equal(h.clock.pending, 0)
    })
}

test('close() resolves as soon as the socket says it closed', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    const socket = h.sockets[0]! as FakeSocket & { readyState?: number }
    socket.readyState = 1

    let closed = false
    void h.stream.close().then(() => {
        closed = true
    })
    await settle()
    socket.drop(1000)
    await settle()

    assert.equal(closed, true)
    assert.equal(h.clock.pending, 0)
})

test('a plain string is one name, and anything else that is not a list of names is refused before sending', async () => {
    const h = harness({})
    await settle()
    h.stream.subscribe({
        channels: ['quotes'],
        symbols: 'AAPL',
        accounts: 'account-1',
        sources: 'massive',
    } as never)
    h.stream.subscribe({
        channels: ['orders'],
        assetClasses: 'stock',
        events: 'order.filled',
    } as never)
    await settle()

    for (const socket of h.sockets) {
        h.hello(socket)
    }

    await settle()
    assert.deepEqual(
        h.sockets
            .flatMap(socket => socket.commands('subscribe'))
            .map(({ op: _op, id: _id, ...command }) => command),
        [
            {
                channels: ['quotes'],
                symbols: ['AAPL'],
                sources: ['massive'],
                accounts: ['account-1'],
            },
            {
                channels: ['orders'],
                asset_classes: ['stock'],
                events: ['order.filled'],
            },
        ],
    )

    for (const name of [
        'symbols',
        'accounts',
        'sources',
        'assetClasses',
        'events',
    ]) {
        for (const value of [null, 5, {}, '', [''], [5], [null]]) {
            assert.throws(
                () =>
                    h.stream.subscribe({
                        channels: ['quotes', 'orders'],
                        symbols: ['AAPL'],
                        [name]: value,
                    } as never),
                InvalidArgumentError,
                `${name}: ${JSON.stringify(value)}`,
            )
        }
    }

    await h.stream.close()
})

test('a server message of the wrong shape never throws out of the socket handler', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    const iterator = h.stream[Symbol.asyncIterator]()
    await settle()
    const socket = h.sockets[0]!
    h.hello(socket)
    await settle()

    assert.doesNotThrow(() => {
        socket.say({ ...quote([], '1'), subscriptions: 5 })
        socket.say({
            type: 'error',
            id: 's1',
            code: { toString: 1 },
            message: { toString: 1 },
        })
    })

    await assert.rejects(async () => {
        for (let n = 0; n < 10; n++) {
            await iterator.next()
        }
    }, StreamSubscriptionRefusedError)
})

const account = (id: string, mode = 'live') => ({
    connection_account_id: id,
    mode,
    broker_slug: 'alpaca',
    platform_broker_slug: 'alpaca',
    channels: ['orders', 'positions', 'quotes'],
})

function helloWith(socket: FakeSocket, ...accounts: object[]): void {
    socket.say({
        type: 'hello',
        ts: '2026-01-02T15:04:05Z',
        protocol: 'traderspost.stream.v1',
        session_id: 'ses_1',
        expires_at: '2030-01-01T00:00:00Z',
        heartbeat_interval_ms: 25000,
        limits: {
            max_subscriptions: 25,
            max_symbols: 100,
            max_message_bytes: 16384,
        },
        accounts,
    })
}

const removal = (...removed: object[]) => ({
    type: 'access.changed',
    added: [],
    removed,
    grant_version: 2,
})

/** Drops the socket and returns what the next connection subscribes, without the ids, after its `hello` listing `accounts`. */
async function reconnected(
    h: ReturnType<typeof harness>,
    ...accounts: object[]
): Promise<Record<string, unknown>[]> {
    const before = h.sockets.length
    h.sockets.at(-1)!.drop(1006)
    await h.clock.advance(60_000)
    assert.equal(h.sockets.length, before + 1)
    const socket = h.sockets.at(-1)!
    helloWith(socket, ...accounts)
    await settle()

    return socket
        .commands('subscribe')
        .map(({ op: _op, id: _id, channels: _channels, ...rest }) => rest)
}

const ordersOf = (...accounts: unknown[]) =>
    ({ channels: ['orders'], accounts }) as never

test('after access.changed only the accounts that are left are subscribed again, and the caller keeps its own list', async () => {
    const mine = ['kept', 'gone']
    const objects = [{ connectionAccountId: 'gone' }]
    const h = harness({
        subscriptions: [
            ordersOf(...mine),
            { channels: ['orders'] },
            ordersOf(...objects),
        ],
    })
    await settle()
    helloWith(h.sockets[0]!, account('kept'), account('gone'))
    h.sockets[0]!.say(removal({ connection_account_id: 'gone', mode: 'live' }))
    await settle()

    assert.deepEqual(await reconnected(h, account('kept')), [
        { accounts: ['kept'] },
        {},
    ])
    // an account that comes back is not restored
    h.sockets.at(-1)!.say({
        ...removal(),
        added: [account('gone')],
    })
    assert.deepEqual(await reconnected(h, account('kept'), account('gone')), [
        { accounts: ['kept'] },
        {},
    ])
    assert.deepEqual(mine, ['kept', 'gone'])
    assert.deepEqual(objects, [{ connectionAccountId: 'gone' }])
    await h.stream.close()
})

test('an account that is left without a mode stays, and without any account only the sources are replayed', async () => {
    const h = harness({
        subscriptions: [
            {
                channels: ['quotes'],
                symbols: ['AAPL'],
                sources: ['massive'],
                accounts: ['gone'],
            },
            { channels: ['quotes'], symbols: ['MSFT'], accounts: ['kept'] },
        ],
    })
    await settle()
    helloWith(
        h.sockets[0]!,
        account('gone'),
        account('kept'),
        account('kept', 'paper'),
    )
    h.sockets[0]!.say(
        removal(
            { connection_account_id: 'gone', mode: 'live' },
            { connection_account_id: 'kept', mode: 'paper' },
        ),
    )
    await settle()

    assert.deepEqual(await reconnected(h, account('kept')), [
        { symbols: ['AAPL'], sources: ['massive'] },
        { symbols: ['MSFT'], accounts: ['kept'] },
    ])
    await h.stream.close()
})

test('an account removed while disconnected is dropped at hello; one that was never listed is left for the server to refuse', async () => {
    const h = harness({ subscriptions: [ordersOf('kept', 'gone', 'other')] })
    await settle()
    helloWith(h.sockets[0]!, account('kept'), account('gone'))
    await settle()

    assert.deepEqual(await reconnected(h, account('kept')), [
        { accounts: ['kept', 'other'] },
    ])
    await h.stream.close()
})

test('a subscription whose only account went while disconnected is sent as it was, once, so the refusal says so', async () => {
    const h = harness({
        subscriptions: [ordersOf('gone'), { channels: ['positions'] }],
    })
    await settle()
    helloWith(h.sockets[0]!, account('gone'))
    await settle()

    assert.deepEqual(await reconnected(h), [{ accounts: ['gone'] }, {}])
    const socket = h.sockets.at(-1)!
    socket.say({
        type: 'error',
        id: socket.commands('subscribe')[0]!.id,
        code: 'not_found',
        message: 'unknown account',
    })
    assert.deepEqual(await reconnected(h), [{}])
    await h.stream.close()
})

test('an unanswered subscribe that access.changed overtakes is sent again without the account, not reported', async () => {
    const h = harness({
        subscriptions: [ordersOf('kept', 'gone'), ordersOf('gone')],
    })
    await settle()
    const socket = h.sockets[0]!
    helloWith(socket, account('kept'), account('gone'))
    await settle()
    socket.say(removal({ connection_account_id: 'gone', mode: 'live' }))

    for (const command of socket.commands('subscribe')) {
        socket.say({
            type: 'error',
            id: command.id,
            code: 'not_found',
            message: 'unknown account',
        })
    }

    await settle()

    assert.deepEqual(
        socket.commands('subscribe').map(command => command.accounts),
        [['kept', 'gone'], ['gone'], ['kept']],
    )
    assert.deepEqual(h.of('error'), [])
    assert.deepEqual(h.of('stream.closed'), [])

    // the narrowed one is refused like any other
    socket.say({
        type: 'error',
        id: socket.commands('subscribe')[2]!.id,
        code: 'not_found',
        message: 'unknown account',
    })
    assert.ok((await h.finished) instanceof StreamSubscriptionRefusedError)
})

test('the options are taken when the stream is created: changing the object later changes nothing', async () => {
    const clock = new FakeClock()
    const sockets: FakeSocket[] = []
    const waits: number[] = []
    const webSocketOptions: Record<string, unknown> = { handshakeTimeout: 1 }
    const options: StreamOptions = {
        subscriptions: [QUOTES],
        clock,
        random: () => 0,
        backoffBaseMs: 5_000,
        webSocketOptions,
        webSocket: class extends FakeSocket {
            constructor(
                url: string,
                protocols?: string | string[],
                socketOptions?: { headers?: Record<string, string> },
            ) {
                super(url, protocols, socketOptions)
                sockets.push(this)
            }
        } as unknown as WebSocketConstructor,
    }
    const stream = createStream(async () => sessionOf(1), options)
    stream.on('stream.reconnecting', event => waits.push(event.delayMs))
    options.backoffBaseMs = 20_000
    webSocketOptions.handshakeTimeout = 2
    void stream.start()
    await settle()

    sockets[0]!.drop(1006)
    await settle()

    assert.deepEqual(waits, [5_000])
    assert.equal(
        (sockets[0]!.options as Record<string, unknown>).handshakeTimeout,
        1,
    )
    await stream.close()
})

for (const how of ['access.changed', 'hello']) {
    test(`an account named with a mode goes with that mode, one named without stays while any mode does, seen at ${how}`, async () => {
        const h = harness({
            subscriptions: [
                ordersOf(
                    { connectionAccountId: 'a', mode: 'live' },
                    { connectionAccountId: 'b' },
                ),
                ordersOf({ connectionAccountId: 'a' }),
                ordersOf({ connectionAccountId: 'a', mode: 'paper' }),
            ],
        })
        await settle()
        const left = [account('a', 'paper'), account('b')]
        helloWith(h.sockets[0]!, account('a'), ...left)
        await settle()

        if (how === 'access.changed') {
            h.sockets[0]!.say(
                removal({ connection_account_id: 'a', mode: 'live' }),
            )
        }

        assert.deepEqual(await reconnected(h, ...left), [
            { accounts: [{ connection_account_id: 'b' }] },
            { accounts: [{ connection_account_id: 'a' }] },
            { accounts: [{ connection_account_id: 'a', mode: 'paper' }] },
        ])
        await h.stream.close()
    })
}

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
    refuse(count: number, status?: string): void
    upgrades: number
    close(): Promise<void>
}

async function gateway(): Promise<Gateway> {
    let refusals = 0
    let refusal = '503 Service Unavailable'
    const server: Server = createServer()
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols =>
            protocols.has('traderspost.v1') ? 'traderspost.v1' : false,
    })
    const fake: Gateway = {
        port: 0,
        connections: [],
        upgrades: 0,
        refuse: (count, status) => {
            refusals = count
            refusal = status ?? refusal
        },
        close: async () => {
            wss.clients.forEach(client => client.terminate())
            wss.close()
            await new Promise(resolve => server.close(resolve))
        },
    }

    server.on('upgrade', (request, socket, head) => {
        fake.upgrades++

        if (refusals > 0) {
            refusals--
            socket.write(
                `HTTP/1.1 ${refusal}\r\nRetry-After: 2\r\nConnection: close\r\n\r\n`,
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

test('the default WebSocket on Node.js with ws installed streams quotes, the ticket as a header', async () => {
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
        assert.equal(gw.connections[0]!.via, 'header')
        assert.match(gw.connections[0]!.ticket ?? '', /^real-market-/)
    } finally {
        await stream.close()
        await gw.close()
    }
})

test('by default Node sees a refused handshake: a 403 ends the stream instead of retrying for ever', async () => {
    const gw = await gateway()
    gw.refuse(100, '403 Forbidden')
    const stream = clientFor(gw).stream({ subscriptions: [QUOTES] })
    let error: unknown

    try {
        void stream.start().catch((reason: unknown) => (error = reason))
        await waitFor(
            () => error !== undefined,
            'the refusal to end the stream',
        )

        assert.ok(error instanceof StreamClosedError)
        assert.equal(error.status, 403)
        assert.equal(gw.upgrades, 1)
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
        maxPayload: 1 << 20,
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
    assert.deepEqual(sub.sockets[0]!.options, {
        maxPayload: 1 << 20,
        ca: 'PEM',
    })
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

test('a session whose end is past, missing or unreadable is not renewed: the socket ends with it', async () => {
    for (const expiresAt of [
        '2026-01-02T15:03:00Z',
        '2026-01-02T15:04:05Z',
        undefined,
        'soon',
    ]) {
        const h = harness({
            subscriptions: [QUOTES],
            silenceTimeoutMs: Infinity,
        })
        await settle()
        h.sockets[0]!.say({
            type: 'hello',
            ts: '2026-01-02T15:04:05Z',
            protocol: 'traderspost.stream.v1',
            session_id: 'ses_1',
            expires_at: expiresAt,
            limits: {},
            accounts: [],
        })

        await h.clock.advance(3_600_000)

        assert.equal(h.sessions(), 1, String(expiresAt))
        await h.stream.close()
    }
})

test('a reauthorized answer with a past end schedules no further renewal', async () => {
    const h = harness({
        subscriptions: [QUOTES],
        silenceTimeoutMs: Infinity,
    })
    await settle()
    h.hello(h.sockets[0]!)
    await h.clock.advance(720_000)
    assert.equal(h.sessions(), 2)

    h.sockets[0]!.say({
        type: 'reauthorized',
        expires_at: '2026-01-02T15:03:00Z',
    })
    await h.clock.advance(3_600_000)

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

test('a failing token provider is retried for an endpoint that joins a connected stream', async () => {
    let fail = false
    const h = harness({ subscriptions: [QUOTES] }, async n => {
        if (fail) {
            fail = false
            throw new ConfigurationError('The token provider failed.')
        }

        return sessionOf(n)
    })
    await settle()
    h.hello(h.sockets[0]!)
    // Past the time a session is shared between the endpoints, so this one asks for its own.
    await h.clock.advance(11_000)

    fail = true
    h.stream.subscribe(ORDERS)
    await settle()

    assert.equal(h.of('stream.closed').length, 0)
    assert.equal(h.sockets[0]!.closedWith, undefined)
    assert.equal(h.of('stream.reconnecting').length, 1)
    await h.clock.advance(1000)
    assert.equal(h.sockets.length, 2)
    await h.stream.close()
    assert.equal(await h.finished, undefined)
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

test('resync() asks for new snapshots of the accepted orders subscriptions: all of them, one, or one account of one', async () => {
    const h = harness({})
    const first = h.stream.subscribe(ORDERS)
    const second = h.stream.subscribe({ channels: ['orders'] })
    h.stream.subscribe(QUOTES)
    await settle()
    const market = h.sockets.find(socket => socket.url.endsWith('/market'))!
    const trading = h.sockets.find(socket => socket.url.endsWith('/trading'))!
    h.hello(market)
    h.hello(trading, 'ses_2')
    await settle()
    const resyncs = () =>
        trading.commands('resync').map(({ id, ...rest }) => rest)

    h.stream.resync()
    assert.deepEqual(resyncs(), [], 'nothing to name before `subscribed`')

    trading.say({ type: 'subscribed', id: 's1', subscription_id: 'sub_a' })
    trading.say({ type: 'subscribed', id: 's2', subscription_id: 'sub_b' })
    await settle()
    h.stream.resync()
    h.stream.resync(second)
    h.stream.resync(first, 'account-1')

    assert.deepEqual(resyncs(), [
        { op: 'resync', subscription_id: 'sub_a' },
        { op: 'resync', subscription_id: 'sub_b' },
        { op: 'resync', subscription_id: 'sub_b' },
        {
            op: 'resync',
            subscription_id: 'sub_a',
            connection_account_id: 'account-1',
        },
    ])
    assert.equal(market.commands('resync').length, 0, 'quotes have no snapshot')
    await h.stream.close()
})

test('a runtime with no WebSocket and no ws package fails start() with a StreamUnavailableError that says what to install', async () => {
    const loader = require('node:module') as {
        _load(request: string, ...rest: unknown[]): unknown
    }
    const load = loader._load
    const holder = globalThis as { WebSocket?: unknown }
    const original = holder.WebSocket

    delete holder.WebSocket
    loader._load = function (request, ...rest) {
        if (request === 'ws') {
            throw new Error("Cannot find package 'ws'")
        }

        return load.call(this, request, ...rest)
    }

    try {
        for (const [options, message] of [
            [{}, /this runtime has none.*npm install ws/],
            [{ ticketIn: 'header' }, /need the ws package.*npm install ws/],
        ] as const) {
            const stream = createStream(async () => sessionOf(1), {
                subscriptions: [QUOTES],
                ...options,
            })

            await assert.rejects(stream.start(), (error: unknown) => {
                assert.ok(error instanceof StreamUnavailableError)
                assert.match(error.message, message)

                return true
            })
        }
    } finally {
        loader._load = load

        if (original !== undefined) {
            holder.WebSocket = original
        }
    }
})

test('the causes of stream.closed are the ones the stream emits', () => {
    // The compiler refuses this object when a cause of the type is missing from it, or when it names one the type lacks.
    const causes: Record<ClosedEvent['cause'], true> = {
        'access-removed': true,
        'protocol-error': true,
        'idle': true,
        'replaced': true,
        'no-scope': true,
        'session-refused': true,
        'subscription-refused': true,
        'handshake-refused': true,
    }

    assert.equal(Object.keys(causes).length, 8)
})

test('a goodbye asking for a huge wait waits one hour, never at once', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'goodbye',
        reason: 'going_away',
        reconnect_after_ms: 1e12,
    })
    h.sockets[0]!.drop(4503)
    await settle()

    assert.equal(
        (h.of('stream.reconnecting')[0] as { delayMs: number }).delayMs,
        3_600_000,
    )
    await h.stream.close()
})

test('a refused handshake with an HTTP date in Retry-After waits until then', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.sockets[0]!.refuse(503, {
        'retry-after': new Date(Date.now() + 120_000).toUTCString(),
    })
    await settle()

    const { delayMs } = h.of('stream.reconnecting')[0] as { delayMs: number }
    assert.ok(delayMs > 115_000 && delayMs <= 121_000, String(delayMs))
    await h.stream.close()
})

test('a heartbeat of zero or less is a configuration error', () => {
    for (const value of [0, -1, NaN]) {
        for (const name of ['pingIntervalMs', 'silenceTimeoutMs']) {
            assert.throws(
                () => createStream(async () => sessionOf(1), { [name]: value }),
                ConfigurationError,
                `${name} ${value}`,
            )
        }
    }
})

test('a ping interval longer than a timer takes, Infinity included, is not given to the timer, which would fire at once', async () => {
    const delays: number[] = []

    for (const pingIntervalMs of [Infinity, 3e9]) {
        const clock = new FakeClock()
        const set = clock.setTimeout.bind(clock)
        clock.setTimeout = (run, milliseconds) => {
            delays.push(milliseconds)

            return set(run, milliseconds)
        }
        const h = harness({ subscriptions: [QUOTES], clock, pingIntervalMs })
        await settle()
        await h.stream.close()
    }

    assert.ok(Math.max(...delays) <= 2_147_483_647, String(delays))
})

test('a close from a hello or stream.connected listener leaves no timer and opens nothing again', async () => {
    for (const type of ['hello', 'stream.connected'] as const) {
        const h = harness({ subscriptions: [QUOTES] })
        h.stream.on(type, () => void h.stream.close())
        await settle()
        h.hello(h.sockets[0]!)
        await settle()

        assert.equal(h.clock.pending, 0, type)
        assert.equal(
            h.of('stream.connected').length,
            type === 'hello' ? 0 : 1,
            type,
        )
        await h.clock.advance(1_000_000)
        assert.equal(h.sessions(), 1, type)
    }
})

test('each endpoint has its own room in the queue, and a gap reaches the listeners', async () => {
    const h = harness({ subscriptions: [QUOTES, ORDERS], maxQueue: 2 })
    h.stream[Symbol.asyncIterator]()
    await settle()
    const [market, trading] = ['market', 'trading'].map(
        name => h.sockets.find(socket => socket.url.includes(name))!,
    )
    h.hello(market!)
    h.hello(trading!)
    const order = (seq: number) => ({
        type: 'order',
        ts: 't',
        seq,
        data: { id: `o${seq}`, symbol: 'AAPL', side: 'buy' },
    })

    for (const symbol of ['AAPL', 'TSLA']) {
        market!.say({ type: 'quote', ts: 't', data: { symbol } })
    }

    trading!.say(order(1))
    trading!.say(order(2))
    assert.equal(trading!.closedWith, undefined)
    assert.equal(h.of('stream.gap').length, 0)

    trading!.say(order(3))
    assert.equal(trading!.closedWith?.[0], 4000)
    assert.equal(market!.closedWith, undefined)
    assert.deepEqual(
        h.of('stream.gap').map(event => ({ ...event })),
        [{ type: 'stream.gap', endpoint: 'trading', dropped: 3 }],
    )
    await h.stream.close()
})

test('an acknowledged subscribe is forgotten, so a long-lived stream does not grow', async () => {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    h.hello(h.sockets[0]!)
    h.sockets[0]!.say({
        type: 'subscribed',
        id: 's1',
        subscription_id: 'sub_1',
    })

    const { loops } = h.stream as unknown as {
        loops: Map<string, { pendingIds: Map<string, unknown> }>
    }
    assert.equal(loops.get('market')!.pendingIds.size, 0)
    await h.stream.close()
})

test('a close or abort from a stream.reconnecting listener does not wait out the back-off', async () => {
    for (const how of ['close', 'abort'] as const) {
        const controller = new AbortController()
        const h = harness({
            subscriptions: [QUOTES],
            signal: controller.signal,
        })
        h.stream.on('stream.reconnecting', () => {
            if (how === 'close') {
                void h.stream.close()
            } else {
                controller.abort()
            }
        })
        await settle()
        h.hello(h.sockets[0]!)
        h.sockets[0]!.drop(1006)
        await settle()

        assert.equal(h.clock.pending, 0, how)
    }
})

// A synchronous block in a listener or a `for await` body: time passes, and the timer runs before the socket is read.

async function connected() {
    const h = harness({ subscriptions: [QUOTES] })
    await settle()
    const socket = h.sockets[0]!
    h.hello(socket)
    await settle()

    return { h, socket }
}

test('what arrived while the process was busy is read before a connection is judged silent', async () => {
    const { h, socket } = await connected()

    await h.clock.advance(59_999)
    h.clock.time += 500
    h.clock.fireDue()
    socket.say({ type: 'pong', id: 'p2' })
    await h.clock.advance(0)

    assert.equal(h.of('stream.reconnecting').length, 0)
    assert.equal(socket.closedWith, undefined)
    await h.stream.close()
})

test('a quiet connection is pinged once more after a long block, not dropped', async () => {
    const { h, socket } = await connected()

    h.clock.time += 70_000
    await h.clock.advance(0)
    assert.equal(h.of('stream.reconnecting').length, 0)
    assert.ok(socket.commands('ping').length > 0)

    socket.say({ type: 'pong', id: 'p1' })
    await h.clock.advance(20_000)
    assert.equal(h.of('stream.reconnecting').length, 0)
    await h.stream.close()
})

test('a connection that stays silent after a long block is dropped one ping later', async () => {
    const { h, socket } = await connected()

    h.clock.time += 70_000
    await h.clock.advance(20_000)

    assert.equal(h.of('stream.reconnecting').length, 1)
    assert.ok(socket.closedWith)
    await h.stream.close()
})

test('a silent connection is dropped on time whatever the ping interval is, Infinity included', async () => {
    for (const pingIntervalMs of [Infinity, 3000]) {
        const h = harness({
            subscriptions: [QUOTES],
            pingIntervalMs,
            silenceTimeoutMs: 1000,
        })
        await settle()
        h.hello(h.sockets[0]!)
        await h.clock.advance(600)
        h.sockets[0]!.say({ type: 'pong' })
        await h.clock.advance(999)
        assert.equal(h.of('stream.reconnecting').length, 0)

        await h.clock.advance(1)

        assert.equal(
            (h.of('stream.reconnecting')[0] as { reason?: string })?.reason,
            'silent',
            String(pingIntervalMs),
        )
        await h.stream.close()
        assert.equal(h.clock.pending, 0)
    }
})

test('the abort listener of a signal is removed when the stream ends', async () => {
    const { signal } = new AbortController()
    const listeners = () => getEventListeners(signal, 'abort').length

    const closed = harness({ subscriptions: [QUOTES], signal })
    await settle()
    assert.equal(listeners(), 1)
    await closed.stream.close()
    assert.equal(listeners(), 0, 'after close()')

    const unstarted = createStream(async () => sessionOf(1), { signal })
    await unstarted.close()
    assert.equal(listeners(), 0, 'closed before it started')

    const ended = harness({ subscriptions: [QUOTES], signal })
    await settle()
    ended.hello(ended.sockets[0]!)
    ended.sockets[0]!.drop(4403)
    await ended.finished
    assert.equal(listeners(), 0, 'after it ended by itself')
})

test('an account id is sent in lower case, as the gateway compares it exactly', async () => {
    const h = harness({})
    const subscription = h.stream.subscribe({
        channels: ['orders'],
        accounts: ['AB-1', { connectionAccountId: 'CD-2', mode: 'live' }],
    })
    await settle()
    const trading = h.sockets.find(socket => socket.url.endsWith('/trading'))!
    h.hello(trading)
    await settle()

    assert.deepEqual(trading.commands('subscribe')[0]!['accounts'], [
        'ab-1',
        { connection_account_id: 'cd-2', mode: 'live' },
    ])

    trading.say({ type: 'subscribed', id: 's1', subscription_id: 'sub_a' })
    await settle()
    h.stream.resync(subscription, 'AB-1')

    assert.equal(
        trading.commands('resync')[0]!['connection_account_id'],
        'ab-1',
    )
    await h.stream.close()
})

/**
 * The gateway's limit on commands (packages/stream-core/src/hub.ts): 20 at once, then 10 a second, the rest refused with
 * `limit_exceeded`; pings are exempt. It accepts each subscription it takes.
 */
function limited(h: ReturnType<typeof harness>, socket: FakeSocket) {
    const taken: Record<string, unknown>[] = []
    let refused = 0
    let allowance = 20
    let at = h.clock.time
    const send = socket.send.bind(socket)

    socket.send = data => {
        send(data)

        const command = JSON.parse(data) as Record<string, unknown>

        if (command.op === 'ping') {
            return
        }

        allowance = Math.min(20, allowance + (h.clock.time - at) / 100)
        at = h.clock.time

        if (allowance < 1) {
            refused++

            return
        }

        allowance--
        taken.push(command)

        if (command.op === 'subscribe') {
            queueMicrotask(() =>
                socket.say({
                    type: 'subscribed',
                    id: command.id,
                    subscription_id: `sub_${String(command.id)}`,
                }),
            )
        }
    }

    return {
        taken,
        refused: () => refused,
        ops: (op: string) => taken.filter(command => command.op === op),
    }
}

/** A stream of the market endpoint with `count` quote subscriptions, its gateway enforcing the limit, not yet greeted. */
async function paced(count: number) {
    const h = harness({
        subscriptions: Array.from({ length: count }, (_, n) => ({
            channels: ['quotes' as const],
            symbols: [`S${n}`],
        })),
    })
    await settle()

    return { h, gateway: limited(h, h.sockets[0]!) }
}

test('25 subscriptions are sent within the gateway limit, at connect and again at reconnect', async () => {
    const { h, gateway } = await paced(25)
    h.hello(h.sockets[0]!)
    await settle()

    assert.equal(gateway.taken.length, 15, 'the burst, without waiting')
    await h.clock.advance(1250)
    assert.deepEqual([gateway.taken.length, gateway.refused()], [25, 0])

    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    const again = limited(h, h.sockets[1]!)
    h.hello(h.sockets[1]!, 'ses_2')
    await settle()

    assert.equal(again.taken.length, 15, 'a new connection has its own burst')
    await h.clock.advance(1250)
    assert.deepEqual([again.taken.length, again.refused()], [25, 0])
    assert.equal(h.of('error').length, 0)
    await h.stream.close()
})

test('100 subscriptions are all accepted, none refused', async () => {
    const { h, gateway } = await paced(100)
    h.hello(h.sockets[0]!)
    await h.clock.advance(11_000)

    assert.deepEqual([gateway.taken.length, gateway.refused()], [100, 0])
    assert.equal(h.of('subscribed').length, 100)
    await h.stream.close()
})

test('subscriptions withdrawn at once are unsubscribed within the limit, before what is subscribed after them', async () => {
    const { h, gateway } = await paced(1)
    const held = Array.from({ length: 18 }, (_, n) =>
        h.stream.subscribe({ channels: ['quotes'], symbols: [`S${n}`] }),
    )
    h.hello(h.sockets[0]!)
    await h.clock.advance(3000)
    held.forEach(subscription => subscription.unsubscribe())
    h.stream.subscribe({ channels: ['quotes'], symbols: ['LAST'] })
    await h.clock.advance(3000)

    assert.equal(gateway.refused(), 0)
    assert.equal(gateway.ops('unsubscribe').length, 18)
    assert.deepEqual(gateway.taken.at(-1)!['symbols'], ['LAST'])
    await h.stream.close()
})

test('a subscription withdrawn while it waits is never written; a close drops what waits', async () => {
    const { h, gateway } = await paced(20)
    const late = h.stream.subscribe({ channels: ['quotes'], symbols: ['LATE'] })
    h.hello(h.sockets[0]!)
    await settle()
    late.unsubscribe()
    await h.clock.advance(250)

    assert.equal(gateway.taken.length, 17)
    await h.stream.close()
    await h.clock.advance(10_000)
    assert.equal(gateway.taken.length, 17)
    assert.equal(h.clock.pending, 0)

    const other = await paced(15)
    const waiting = other.h.stream.subscribe({
        channels: ['quotes'],
        symbols: ['LATE'],
    })
    other.h.hello(other.h.sockets[0]!)
    await settle()
    waiting.unsubscribe()
    await other.h.clock.advance(1000)

    assert.equal(other.gateway.taken.length, 15, 'no command for it at all')
    await other.h.stream.close()
})

test('a renewal goes ahead of the subscriptions that wait', async () => {
    const { h, gateway } = await paced(100)
    h.hello(h.sockets[0]!, 'ses_1', 8000)
    await h.clock.advance(12_000)

    const ops = gateway.taken.map(command => command.op)
    assert.equal(gateway.refused(), 0)
    assert.ok(ops.indexOf('reauthorize') >= 0, 'renewed')
    assert.ok(ops.indexOf('reauthorize') < ops.lastIndexOf('subscribe'))
    await h.stream.close()
})

/** A `hello` that lists these accounts, all of them live. */
function greet(
    h: ReturnType<typeof harness>,
    socket: FakeSocket,
    ids: string[],
) {
    socket.say({
        type: 'hello',
        session_id: 'ses',
        expires_at: new Date(h.clock.time + 900_000).toISOString(),
        accounts: ids.map(id => ({ connection_account_id: id, mode: 'live' })),
    })
}

const orders = (...accounts: string[]) => ({
    channels: ['orders' as const],
    accounts,
})

test('a subscription that was still waiting when the connection dropped loses an account removed meanwhile', async () => {
    const h = harness({
        subscriptions: [
            ...Array.from({ length: 20 }, () => orders('aa')),
            orders('aa', 'xx'),
        ],
    })
    await settle()
    greet(h, h.sockets[0]!, ['aa', 'xx'])
    await settle()

    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    greet(h, h.sockets[1]!, ['aa'])
    await h.clock.advance(2000)

    assert.deepEqual(h.sockets[1]!.commands('subscribe').at(-1)!['accounts'], [
        'aa',
    ])
    await h.stream.close()
})

test('a subscription refused earlier counts as waiting again from the reconnect on', async () => {
    const h = harness({
        subscriptions: [
            ...Array.from({ length: 15 }, () => orders('aa')),
            ...Array.from({ length: 5 }, () => orders('bad')),
        ],
    })
    const refuse = (socket: FakeSocket, account: string) =>
        socket
            .commands('subscribe')
            .filter(command => String(command['accounts']) === account)
            .forEach(command =>
                socket.say({
                    type: 'error',
                    id: command.id,
                    code: 'not_found',
                }),
            )
    await settle()
    greet(h, h.sockets[0]!, ['aa'])
    await h.clock.advance(2000)
    refuse(h.sockets[0]!, 'bad')

    h.sockets[0]!.drop(1006)
    await h.clock.advance(1000)
    greet(h, h.sockets[1]!, ['aa'])
    await settle()
    refuse(h.sockets[1]!, 'aa')
    await settle()

    assert.equal(h.of('stream.closed').length, 0, 'five still wait')
    await h.clock.advance(1000)
    assert.equal(h.sockets[1]!.commands('subscribe').length, 20)
    await h.stream.close()
})

test('printing or serializing a stream does not show what webSocketOptions hold, a proxy password among them', async () => {
    // A proxy agent keeps its address, password included, in a property of its own.
    const webSocketOptions = {
        proxy: 'http://user:s3cret-pass@proxy.example:8080',
        agent: {
            proxy: new URL('http://user:s3cret-pass@proxy.example:8080'),
        },
    }
    const h = harness({ webSocketOptions, subscriptions: [QUOTES] })
    const shown = () =>
        JSON.stringify(h.stream) +
        inspect(h.stream, { depth: 20, showHidden: true })

    assert.doesNotMatch(shown(), /s3cret-pass/)
    await settle()
    h.hello(h.sockets[0]!)
    await settle()
    assert.doesNotMatch(shown(), /s3cret-pass/)
    await h.stream.close()
})

test('onListenerError and random that are methods of the options are called on them', async () => {
    const clock = new FakeClock()
    const sockets: FakeSocket[] = []

    class Recorded extends FakeSocket {
        constructor(url: string) {
            super(url, undefined, undefined)
            sockets.push(this)
        }
    }

    class Options {
        #errors: unknown[] = []
        subscriptions = [QUOTES]
        clock = clock
        webSocket = Recorded as unknown as WebSocketConstructor
        get errors() {
            return this.#errors
        }
        onListenerError(error: unknown) {
            this.#errors.push(error)
        }
        random() {
            return this.#errors.length
        }
    }

    const options = new Options()
    const stream = createStream(async () => sessionOf(1), options)

    stream.on('hello', () => {
        throw new Error('listener')
    })
    void stream.start().catch(() => undefined)
    await settle()
    sockets[0]!.say({
        type: 'hello',
        session_id: 'ses',
        expires_at: new Date(clock.time + 900_000).toISOString(),
        accounts: [],
    })
    await settle()

    assert.equal(options.errors.length, 1)
    assert.equal(stream.options.random!(), 1)
    await stream.close()
})
