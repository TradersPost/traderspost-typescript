import type { StreamingSession } from '../generated/src/models/StreamingSession'
import {
    ApiError,
    ConfigurationError,
    InvalidArgumentError,
    TradersPostError,
} from './errors'
import { retryAfterSeconds, BODY_LEFT_OUT, flattened } from './internal'
import { Queue } from './queue'
import { decode } from './stream-decode'
import type {
    ClosedEvent,
    StreamEndpointName,
    StreamEvent,
    SyntheticEvent,
} from './stream-types'

export * from './stream-types'

// ---------------------------------------------------------------------------------------------------------------- errors

/**
 * The stream ended with an error and will not reconnect: the access was removed (close 4403), the client broke the protocol (4400), or a
 * newer connection replaced this one (4409, a {@link StreamReplacedError}). An error that stops an endpoint ends the other one too,
 * except a `no-scope` of an endpoint that only `subscribe()` asked for while something else is subscribed: the rest goes on.
 */
export class StreamClosedError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'StreamClosedError'

    /** The endpoint whose socket ended. */
    readonly endpoint: StreamEndpointName
    /** The WebSocket close code (4400, 4403, 4409), when the server closed the socket. `status` (of the base class) is the HTTP status of a refused handshake. */
    readonly closeCode: number | undefined
    /** The HTTP status the gateway refused the WebSocket handshake with, when that ended the stream. */
    readonly status: number | undefined

    constructor(
        message: string,
        endpoint: StreamEndpointName,
        closeCode?: number,
        cause?: unknown,
        status?: number,
    ) {
        super(message, { cause })
        this.status = status
        this.endpoint = endpoint
        this.closeCode = closeCode
    }

    override get retryable(): boolean {
        return false
    }
}

/**
 * A newer connection replaced this one (close 4409). It ends the whole stream, both endpoints, unless `reconnectOnReplaced` is set:
 * two programs that reconnected would replace each other for ever.
 */
export class StreamReplacedError extends StreamClosedError {
    /** @internal */
    static override readonly brand: string = 'StreamReplacedError'
}

/**
 * The server refused a subscription and the stream has no other one, accepted or waiting, so there is nothing left to receive: it
 * ends. (While another subscription is live, the refusal is only the `error` event and the stream goes on.)
 */
export class StreamSubscriptionRefusedError extends StreamClosedError {
    /** @internal */
    static override readonly brand: string = 'StreamSubscriptionRefusedError'

    constructor(
        message: string,
        endpoint: StreamEndpointName,
        /** The `id` of the refused {@link StreamSubscription} (those of `options.subscriptions` are numbered from 1). */
        readonly subscriptionId: number,
        /** The channels that were refused. */
        readonly channels: StreamChannelName[],
        /** The `code` of the server's error: `not_found`, `insufficient_scope`, `limit_exceeded`, ... */
        readonly code: string,
    ) {
        super(message, endpoint)
    }
}

/** There is no WebSocket in this runtime and the optional package `ws` is not installed: `npm install ws`. */
export class StreamUnavailableError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'StreamUnavailableError'

    override get retryable(): boolean {
        return false
    }
}

// ------------------------------------------------------------------------------------------------------------ transport

/** The part of a WebSocket the stream uses: the global `WebSocket` of Node 22+, Bun, Deno and browsers, and the `ws` package, fit it. */
export interface WebSocketLike {
    send(data: string): void
    close(code?: number, reason?: string): void
    addEventListener(type: string, listener: (event: any) => void): void // eslint-disable-line @typescript-eslint/no-explicit-any
    /** 3 once closed. A socket that says nothing of its state is not waited for. */
    readonly readyState?: number
    /** Only the `ws` package has it: destroys the connection of a peer that does not answer the close. */
    terminate?(): void
    removeEventListener(type: string, listener: (event: any) => void): void // eslint-disable-line @typescript-eslint/no-explicit-any
    /**
     * Only the `ws` package has it: its `unexpected-response` event is how a refused handshake (HTTP 503, 429) shows its status and
     * `Retry-After`. The global `WebSocket` hides both, so with it a refused handshake is only a close with code 1006.
     */
    on?(
        event: 'unexpected-response',
        listener: (
            request: { destroy?(): void },
            response: HandshakeResponse,
        ) => void,
    ): unknown
}

export interface HandshakeResponse {
    statusCode?: number
    headers: Record<string, string | string[] | undefined>
    resume?(): void
}

/** `new WebSocket(url, protocols)`; `ws` also takes `{ headers }` as a third argument. */
export type WebSocketConstructor = new (
    url: string,
    protocols?: string | string[],
    options?: { headers?: Record<string, string>; maxPayload?: number },
) => WebSocketLike

/** Time, so a test can run a stream without waiting. */
export interface StreamClock {
    now(): number
    setTimeout(callback: () => void, milliseconds: number): unknown
    clearTimeout(handle: unknown): void
}

/** The longest delay a timer takes: a larger one, `Infinity` included, would fire at once. */
const MAX_TIMER_DELAY = 2_147_483_647

const systemClock: StreamClock = {
    now: () => Date.now(),
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimeout: handle =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
}

interface Transport {
    create: WebSocketConstructor
    /** `ws` sends the ticket as a header, the global WebSocket (which cannot) as the subprotocol `ticket.<ticket>`. */
    header: boolean
}

async function transportFor({
    webSocket: custom,
    webSocketOptions,
    ticketIn,
}: StreamOptions): Promise<Transport> {
    if (custom !== undefined) {
        return { create: custom, header: false }
    }

    const global = (globalThis as { WebSocket?: unknown }).WebSocket
    // The global `WebSocket` takes no third argument, so it would drop `webSocketOptions` and a ticket sent as a header.
    const needsWs = webSocketOptions !== undefined || ticketIn === 'header'
    const standard =
        !needsWs && typeof global === 'function'
            ? {
                  create: global as WebSocketConstructor,
                  header: false,
              }
            : undefined

    // On Node.js `ws` comes first: the global `WebSocket` hides the status of a refused handshake, so a 403 would be retried for ever.
    if (standard === undefined || isNode()) {
        const ws = await wsPackage()

        if (ws !== undefined) {
            return { create: ws, header: true }
        }
    }

    if (standard !== undefined) {
        return standard
    }

    throw new StreamUnavailableError(
        needsWs
            ? "webSocketOptions and ticketIn: 'header' need the ws package or a webSocket of your own: the global WebSocket takes neither. Install it: npm install ws"
            : 'Streaming needs a WebSocket, and this runtime has none (Node.js 20 has no global one). Install the optional package: npm install ws',
    )
}

/** Node.js itself: Bun and Deno say they are too, but their `ws` is a stand-in of their own `WebSocket`. */
function isNode(): boolean {
    const versions =
        typeof process === 'undefined' ? undefined : process.versions

    return (
        versions?.node !== undefined &&
        versions['bun'] === undefined &&
        versions['deno'] === undefined
    )
}

async function wsPackage(): Promise<WebSocketConstructor | undefined> {
    try {
        const name = 'ws'
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const module: any = await import(name)
        const create = module.WebSocket ?? module.default ?? module

        return typeof create === 'function'
            ? (create as WebSocketConstructor)
            : undefined
    } catch {
        return undefined
    }
}

// ------------------------------------------------------------------------------------------------------------- options

export type StreamChannelName = 'quotes' | 'orders' | 'positions'

/** What to receive. `quotes` come from the market endpoint, `orders` and `positions` from the trading one; the stream opens what it needs. */
export interface SubscriptionRequest {
    channels: StreamChannelName[]
    /** The symbols to quote: required for `quotes`, with `sources` too (`AAPL`, `BTC-USD`, `ESZ2026`). */
    symbols?: string[] | undefined
    /** `'all'` (the default, accounts added later included) or the accounts: ids, or `{ connectionAccountId, mode }`. */
    accounts?:
        | 'all'
        | (
              | string
              | { connectionAccountId: string; mode?: string | undefined }
          )[]
        | undefined
    /**
     * Market data sources of TradersPost (`massive`, `traderspost`: the `hello` event lists them) to take `quotes` from, instead of an
     * account. Naming only sources leaves `accounts` empty. (A TradersPost Paper account is an account that streams quotes: name it, or
     * `'all'`, to read quotes tagged with its id.)
     */
    sources?: string[] | undefined
    /** Narrows `orders` and `positions`. */
    assetClasses?: string[] | undefined
    /** Narrows `orders` to some order events. */
    events?: string[] | undefined
    /** The most often a quote of one symbol is sent, 0 to 60000. Default: every quote. */
    minIntervalMs?: number | undefined
}

export interface StreamOptions {
    /** Subscribed at once, on every connection (resubscribed after each reconnect). Add more with `stream.subscribe()`. */
    subscriptions?: SubscriptionRequest[] | undefined
    /** Ends the stream when aborted, like `stream.close()`. */
    signal?: AbortSignal | undefined
    /**
     * The most data events of one endpoint held for a consumer that reads slowly. Default 1000. Quotes are conflated first (an unread quote of a symbol, for the same subscriptions,
     * is replaced by the newer one, so a slow reader sees the latest value, never a backlog); orders, positions and snapshots are never
     * replaced. When the bound is reached all the same, the unread data of that endpoint is dropped, a `stream.gap` event tells you
     * so, and the endpoint reconnects to receive fresh snapshots. Events are never dropped silently.
     */
    maxQueue?: number | undefined
    /** Reconnect after close 4409 (a newer connection replaced this one) instead of ending with a {@link StreamReplacedError}. Default false: two clients would take the stream from each other forever. */
    reconnectOnReplaced?: boolean | undefined
    /** The WebSocket to use: a class like the global `WebSocket`, or the `ws` package's (`import WebSocket from 'ws'`). Default: on Node.js the `ws` package when it is installed, else the global `WebSocket`, else the `ws` package. */
    webSocket?: WebSocketConstructor | undefined
    /**
     * Passed to the WebSocket constructor as its third argument, for what the global `WebSocket` cannot take: with `ws`, `{ ca }` to
     * trust a certificate authority of your own, `{ agent }` for a proxy, `{ rejectUnauthorized: false }` for a throwaway local
     * certificate. Giving it sends the ticket as the `Authorization` header (see `ticketIn`).
     */
    webSocketOptions?: Record<string, unknown> | undefined
    /**
     * How the ticket reaches the gateway: `'header'` as `Authorization: Bearer <ticket>` (what `ws` does; a browser cannot), or
     * `'subprotocol'` as the second subprotocol `ticket.<ticket>` (what the global `WebSocket` does). Default: `'header'` when the
     * `ws` package is used or `webSocketOptions` is given, otherwise `'subprotocol'`.
     */
    ticketIn?: 'header' | 'subprotocol' | undefined
    /**
     * The WebSocket gateway to connect to instead of the one the session names, for a staging or local gateway or a relay:
     * `wss://relay.internal:8443`. Its scheme, host and port replace those of each address the session returns, and the session
     * address's path (`/stream/market`) is kept after the path of the gateway URL, which is a prefix exactly as the path of `baseUrl` is
     * for REST (`https://proxy.example/tp` reaches `/tp/stream/market`; a trailing slash makes no double slash); `http` and `https`
     * mean `ws` and `wss`. A value with a query, credentials, a fragment or another scheme is refused at once with a
     * `ConfigurationError`. Default: the session's own address (no environment variable is read), which is the one that can move.
     * The sessions themselves still go to the client's `baseUrl`.
     */
    gatewayUrl?: string | undefined
    /** Time, for a test. */
    clock?: StreamClock | undefined
    /** Randomness for the jitter of the back-off, for a test. */
    random?: (() => number) | undefined
    /** Milliseconds between the pings that prove a connection alive. Default 20000. */
    pingIntervalMs?: number | undefined
    /** A connection that has said nothing for this long is dead: it is closed and reconnected. Default 60000. */
    silenceTimeoutMs?: number | undefined
    /** How long before its session ends a socket is renewed with `reauthorize`. Default 180000. */
    renewLeadMs?: number | undefined
    /** The first back-off wait, which doubles at each attempt (with up to this much jitter added). Default 1000. */
    backoffBaseMs?: number | undefined
    /** The longest back-off wait. Default 30000. */
    backoffMaxMs?: number | undefined
    /**
     * Called with the error a listener of `on()` threw, or an `async` one rejected with. Default: it is rethrown as an uncaught
     * error, as `EventEmitter` does; so is what this callback itself throws or rejects with.
     */
    onListenerError?: ((error: unknown) => void) | undefined
}

/** A subscription you made; it is replayed on every reconnect until you end it. */
export interface StreamSubscription {
    readonly id: number
    /** Stops the subscription on the server and stops replaying it. */
    unsubscribe(): void
}

type Listener = (event: StreamEvent) => void

// ---------------------------------------------------------------------------------------------------------------- stream

const KNOWN = new Set([
    'hello',
    'subscribed',
    'unsubscribed',
    'modified',
    'quote',
    'order',
    'position',
    'snapshot',
    'account.status',
    'source.status',
    'access.changed',
    'reauthorized',
    'goodbye',
    'error',
])
/**
 * Takes the accounts of `gone` out of what `part` subscribes: it holds ids and `id mode` pairs (see {@link accountKeys}), and an
 * entry that names a mode goes with its pair, one that does not only with its id. False when that leaves no account and no source: the command is then
 * unchanged, because an empty list, or none, would not say what was meant.
 */
function narrow(part: Part, gone: Set<string>): boolean {
    const accounts = part.command['accounts']

    if (!Array.isArray(accounts)) {
        return true
    }

    const left = accounts.filter(account => {
        if (typeof account === 'string') {
            return !gone.has(account)
        }

        const { connection_account_id: id, mode } = account as {
            connection_account_id: string
            mode?: string
        }

        return !gone.has(mode === undefined ? id : `${id} ${mode}`)
    })

    if (left.length === accounts.length) {
        return true
    }

    if (left.length > 0) {
        part.command = { ...part.command, accounts: left }

        return true
    }

    if (part.command['sources'] === undefined) {
        return false
    }

    const { accounts: _removed, ...command } = part.command
    part.command = command

    return true
}
/** The ids and modes of the accounts a message lists, as the server sent them, which need not be what the type says. */
function accountModes(list: unknown): [id: string, mode: string][] {
    return (Array.isArray(list) ? list : []).flatMap(entry => {
        const { connectionAccountId, mode } = (entry ?? {}) as {
            connectionAccountId?: unknown
            mode?: unknown
        }

        return isName(connectionAccountId)
            ? [[connectionAccountId, String(isName(mode) ? mode : '')]]
            : []
    })
}
/** What is listed when these accounts are: each id, and each id with its mode. */
function accountKeys(modes: [id: string, mode: string][]): string[] {
    return modes.flatMap(([id, mode]) => [id, `${id} ${mode}`])
}
/** The events no later quote is moved ahead of: what came after them must not be read before them. */
const BOUNDARIES = new Set([
    'hello',
    'subscribed',
    'unsubscribed',
    'stream.connected',
    'stream.reconnecting',
    'stream.gap',
    'stream.closed',
])
/** Runs `call`, and hands what it throws, or rejects with when it is `async`, to `failed`. */
function attempt(call: () => unknown, failed: (error: unknown) => void): void {
    try {
        const result = call() as PromiseLike<unknown> | undefined

        if (typeof result?.then === 'function') {
            result.then(undefined, failed)
        }
    } catch (error) {
        failed(error)
    }
}
function uncaught(error: unknown): void {
    queueMicrotask(() => {
        throw error
    })
}
/** How long a closing socket is given to answer before it is abandoned, or terminated where the transport can. */
const CLOSE_GRACE = 1_000
/** The events a slow consumer may lose to a gap (the snapshots of the reconnect restore them). */
const DATA = new Set([
    'quote',
    'order',
    'position',
    'snapshot',
    'account.status',
    'source.status',
])
const CHANNEL_ENDPOINT: Record<StreamChannelName, StreamEndpointName> = {
    quotes: 'market',
    orders: 'trading',
    positions: 'trading',
}
/** A connection that was ready for this long (from its `hello`) resets the back-off; a shorter one is not a success. */
const STAYED_UP = 30_000
/** The least wait before any reconnect, whatever the server's goodbye or `Retry-After` says (0 included) and whatever `backoffBaseMs` is: no tight loop. */
const MIN_RECONNECT_WAIT = 1_000
/** A `Retry-After` is honoured up to this (one hour): reconnecting sooner than the server asked is more load, not less. */
const LONGEST_RETRY_AFTER = 3_600_000
/** The least wait before a session is renewed, so one that ends at once is not renewed in a loop. */
const MIN_RENEW_WAIT = 10_000
/**
 * The most one message of the gateway may hold: it splits snapshots well below this. `ws` refuses a larger one before reading it; the
 * global `WebSocket` cannot, so there it is dropped once it has arrived.
 */
const MAX_MESSAGE_SIZE = 1 << 20
/** A session opened for one endpoint is handed to the other one too (once each) when that asks within this time: one request, not two. */
const SESSION_SHARE_MS = 10_000

interface Part {
    readonly local: number
    readonly endpoint: StreamEndpointName
    /** What is subscribed, on every connection: narrowed, never widened, when an account is removed. */
    command: Record<string, unknown>
    /** It has been sent on some connection. */
    sent?: boolean
    /** Its `subscribe` waits for its turn, on this connection or since one that dropped before it came. */
    queued?: boolean
    /** The account list it was last sent with. */
    sentAccounts?: string
    /** No account and no source is left: it is not held any more. */
    emptied?: boolean
    /** The id the server gave this subscription on the current connection. */
    serverId?: string
    /** Unsubscribed by the caller: told to the server when its `subscribed` answer brings the id. */
    withdrawn?: boolean
    /** The server refused it on the current connection. */
    refused?: boolean
}

interface Outcome {
    code: number
    reason: string
    goodbyeMs?: number
    retryAfterMs?: number
    error?: Error
    /** The stream must not reconnect this endpoint. */
    stop?: { cause: ClosedEvent['cause']; error?: Error }
    stayedUp: boolean
    /** The HTTP status the server refused the WebSocket handshake with. */
    handshakeStatus?: number
    /** The connection said `hello` before it ended. */
    reachedHello?: boolean
}

interface Waiter {
    resolve(result: IteratorResult<StreamEvent>): void
    reject(error: unknown): void
}

interface Held {
    event: StreamEvent
    key?: string
}

function isRefused(error: unknown): boolean {
    const status = error instanceof ApiError ? error.status : undefined

    return (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
    )
}

function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value))
}

function isName(value: unknown): value is string {
    return typeof value === 'string' && value !== ''
}

/**
 * The list of names of a subscription: plain JavaScript may give one name as a string, which is that name; anything else that is
 * not a list of names is refused here, not sent for the server to refuse.
 */
function namesOf(value: unknown, what: string): string[] | undefined {
    if (value === undefined) {
        return undefined
    }

    const names = typeof value === 'string' ? [value] : value

    if (!Array.isArray(names) || !names.every(isName)) {
        throw new InvalidArgumentError(
            `The ${what} of a subscription are a list of non-empty strings.`,
        )
    }

    return [...names]
}

/** Account ids go in lower case: the API takes either, the gateway compares exactly. */
function accountsOf(accounts: unknown): unknown {
    if (accounts === undefined || accounts === 'all') {
        return accounts
    }

    const list = typeof accounts === 'string' ? [accounts] : accounts

    if (Array.isArray(list)) {
        const sent = list.map(account => {
            if (isName(account)) {
                return account.toLowerCase()
            }

            const { connectionAccountId, mode } = (account ?? {}) as {
                connectionAccountId?: unknown
                mode?: unknown
            }

            return isName(connectionAccountId) &&
                (mode === undefined || isName(mode))
                ? {
                      connection_account_id: connectionAccountId.toLowerCase(),
                      ...(mode === undefined ? {} : { mode }),
                  }
                : undefined
        })

        if (!sent.includes(undefined)) {
            return sent
        }
    }

    throw new InvalidArgumentError(
        "The accounts of a subscription are 'all', or a list of ids or `{ connectionAccountId, mode }`.",
    )
}

/**
 * A live stream of quotes (market endpoint) and of orders and positions (trading endpoint): iterate it with `for await`, or listen
 * with `on()` and `start()`. It keeps itself connected: a new session for every connection, `hello`, your subscriptions again, a ping
 * every 20 seconds, the session renewed before it ends, and exponential back-off with jitter after a drop (see the README).
 * `close()` (or `break` out of the loop, or aborting the `signal`) ends it and releases the sockets and timers.
 */
export class Stream implements AsyncIterableIterator<StreamEvent> {
    private readonly clock: StreamClock
    private readonly random: () => number
    private readonly controller = new AbortController()
    private readonly parts = new Map<number, Part[]>()
    private readonly loops = new Map<StreamEndpointName, Endpoint>()
    private readonly listeners = new Map<string, Set<Listener>>()
    private readonly items = new Queue<Held>()
    /** The unread data events in `items`, of each endpoint: the bound is each one's own, so quotes leave orders their room. */
    private readonly unread = new Map<StreamEndpointName, number>()
    private readonly pending = new Map<string, Held>()
    private readonly waiters: Waiter[] = []
    private readonly finished: Promise<void>
    /** The sockets that were closed and have not said so yet. */
    private readonly draining = new Set<Promise<void>>()
    private readonly aborted = (): void => void this.close()
    private resolveFinished!: () => void
    private rejectFinished!: (error: unknown) => void
    private nextLocal = 0
    /** The endpoints of `options.subscriptions`: a session without one of them ends the stream. */
    private readonly built = new Set<StreamEndpointName>()
    private active = 0
    /** An endpoint has said `hello`: from then on a failing token provider is asked again, for every endpoint. @internal */
    connected = false
    private started = false
    private iterating = false
    private ended = false
    private closing = false
    private failure: Error | undefined
    private failureDelivered = false

    /** The gateway of `gatewayUrl`, parsed. @internal */
    readonly gateway:
        | { protocol: 'ws:' | 'wss:'; host: string; prefix: string }
        | undefined

    /**
     * Read through a getter of the instance, so that printing or serializing the stream shows none of it (`webSocketOptions` can
     * hold a proxy password) and a `Proxy` of the stream still reads it. @internal
     */
    declare readonly options: StreamOptions

    /** @internal */
    constructor(
        private readonly openSession: (
            signal: AbortSignal,
        ) => Promise<StreamingSession>,
        given: StreamOptions = {},
        /** The client's `gatewayUrl`, where the options name none. */
        gatewayUrl?: string,
    ) {
        // Taken now: a caller that changes its object later must not change a running stream. `webSocketOptions` is copied one
        // level deep only, because it can hold an agent.
        const options = flattened(given)

        options.gatewayUrl ??= gatewayUrl
        options.webSocketOptions = flattened(options.webSocketOptions)
        Object.defineProperty(this, 'options', {
            configurable: true,
            get: () => options,
        })

        for (const name of ['pingIntervalMs', 'silenceTimeoutMs'] as const) {
            const value = options[name]

            if (value !== undefined && !(value > 0)) {
                throw new ConfigurationError(
                    `${name} must be a number of milliseconds above 0.`,
                )
            }
        }

        this.gateway =
            options.gatewayUrl === undefined
                ? undefined
                : parseGatewayUrl(options.gatewayUrl)
        this.clock = options.clock ?? systemClock
        this.random = options.random ?? Math.random
        this.finished = new Promise<void>((resolve, reject) => {
            this.resolveFinished = resolve
            this.rejectFinished = reject
        })
        this.finished.catch(() => undefined)

        for (const request of options.subscriptions ?? []) {
            const local = this.register(request)

            for (const part of this.parts.get(local) ?? []) {
                this.built.add(part.endpoint)
            }
        }

        if (options.signal !== undefined) {
            if (options.signal.aborted) {
                void this.close()
            } else {
                options.signal.addEventListener('abort', this.aborted, {
                    once: true,
                })
            }
        }
    }

    /** @internal */
    get time(): StreamClock {
        return this.clock
    }

    /** @internal */
    get jitter(): () => number {
        return this.random
    }

    /** @internal */
    get signal(): AbortSignal {
        return this.controller.signal
    }

    /** @internal */
    get isClosing(): boolean {
        return this.closing
    }

    /**
     * The session for an endpoint to connect or renew with. One session carries the tickets of both endpoints, so the second
     * endpoint asking while the first one's request is running (or within a few seconds of it) shares that request, each endpoint
     * taking it once; otherwise a stream with quotes and orders would open two sessions at every reconnect and every renewal.
     * @internal
     */
    session(endpoint: StreamEndpointName): Promise<StreamingSession> {
        const shared = this.sharedSession
        const now = this.time.now()

        if (
            shared !== undefined &&
            !shared.takenBy.has(endpoint) &&
            now - shared.at < SESSION_SHARE_MS
        ) {
            shared.takenBy.add(endpoint)

            return shared.promise
        }

        const promise = this.openSession(this.controller.signal)
        const entry = { promise, at: now, takenBy: new Set([endpoint]) }

        this.sharedSession = entry
        promise.catch(() => {
            if (this.sharedSession === entry) {
                this.sharedSession = undefined
            }
        })

        return promise
    }

    private sharedSession:
        | {
              promise: Promise<StreamingSession>
              at: number
              takenBy: Set<StreamEndpointName>
          }
        | undefined

    /** Whether no subscription is accepted or waiting for an answer: every one was refused. @internal */
    get nothingSubscribed(): boolean {
        return [...this.parts.values()].flat().every(part => part.refused)
    }

    /**
     * Drops an endpoint that only `subscribe()` asked for and the session has no address for, with its subscriptions: true when the
     * rest of the stream goes on, false when this would leave nothing subscribed. @internal
     */
    drop(endpoint: StreamEndpointName): boolean {
        const others = [...this.parts.values()]
            .flat()
            .some(part => part.endpoint !== endpoint && part.refused !== true)

        if (this.built.has(endpoint) || !others) {
            return false
        }

        for (const [local, parts] of this.parts) {
            this.parts.set(
                local,
                parts.filter(part => part.endpoint !== endpoint),
            )
        }

        this.retire(endpoint)

        return true
    }

    /** Stops holding one part of a subscription: it is not subscribed again. @internal */
    forget(part: Part): void {
        const parts = this.parts.get(part.local)

        if (parts !== undefined) {
            this.parts.set(
                part.local,
                parts.filter(other => other !== part),
            )
        }
    }

    /** @internal */
    partsOf(endpoint: StreamEndpointName): Part[] {
        return [...this.parts.values()]
            .flat()
            .filter(part => part.endpoint === endpoint)
    }

    // ------------------------------------------------------------------------------------------------------ subscriptions

    private register(request: SubscriptionRequest): number {
        const channels = request.channels ?? []

        for (const channel of channels) {
            if (!(channel in CHANNEL_ENDPOINT)) {
                throw new InvalidArgumentError(
                    `Unknown channel "${String(channel)}": use quotes, orders or positions.`,
                )
            }
        }

        if (channels.length === 0) {
            throw new InvalidArgumentError(
                'A subscription needs at least one channel: quotes, orders or positions.',
            )
        }

        const quotes = channels.filter(channel => channel === 'quotes')
        const trading = channels.filter(channel => channel !== 'quotes')

        const symbols = namesOf(request.symbols, 'symbols')
        const sources = namesOf(request.sources, 'sources')
        const assetClasses = namesOf(request.assetClasses, 'assetClasses')
        const events = namesOf(request.events, 'events')
        const accounts = accountsOf(request.accounts)

        if (quotes.length > 0 && (symbols ?? []).length === 0) {
            throw new InvalidArgumentError(
                'A quotes subscription needs symbols.',
            )
        }

        const local = ++this.nextLocal
        const parts: Part[] = []
        const shared: Record<string, unknown> = {}

        if (accounts !== undefined) {
            shared.accounts = accounts
        }

        if (quotes.length > 0) {
            parts.push({
                local,
                endpoint: 'market',
                command: {
                    channels: quotes,
                    ...(symbols === undefined ? {} : { symbols }),
                    ...(sources === undefined ? {} : { sources }),
                    ...(request.minIntervalMs === undefined
                        ? {}
                        : { min_interval_ms: request.minIntervalMs }),
                    ...shared,
                },
            })
        }

        if (trading.length > 0) {
            parts.push({
                local,
                endpoint: 'trading',
                command: {
                    channels: trading,
                    ...(assetClasses === undefined
                        ? {}
                        : { asset_classes: assetClasses }),
                    ...(events === undefined ? {} : { events }),
                    ...shared,
                },
            })
        }

        this.parts.set(local, parts)

        return local
    }

    /**
     * Subscribes now, and again after every reconnect. The server's answer arrives as a `subscribed` event (or an `error` event when it
     * refuses, for instance `limit_exceeded`).
     *
     * @throws InvalidArgumentError for a subscription that cannot be valid; Error when the stream has ended.
     */
    subscribe(request: SubscriptionRequest): StreamSubscription {
        if (this.ended || this.closing) {
            throw new Error(
                'The stream has ended: create a new one with client.stream().',
            )
        }

        const local = this.register(request)

        // Before the WebSocket is resolved there is nothing to send to: `start()` opens the endpoints of every part.
        if (this.transport !== undefined) {
            for (const part of this.parts.get(local) ?? []) {
                this.endpoint(part.endpoint).subscribeNow(part)
            }
        }

        return {
            id: local,
            unsubscribe: () => {
                for (const part of this.parts.get(local) ?? []) {
                    this.loops.get(part.endpoint)?.unsubscribeNow(part)
                }

                this.parts.delete(local)
            },
        }
    }

    /**
     * Asks for a new snapshot of the orders and positions after a gap (a `seq` that skipped): of one subscription or of all of them.
     * The server refuses it with `limit_exceeded` when a snapshot of that account was sent in the last 5 seconds.
     */
    resync(
        subscription?: StreamSubscription,
        connectionAccountId?: string,
    ): void {
        for (const part of this.partsOf('trading')) {
            if (subscription === undefined || part.local === subscription.id) {
                this.loops
                    .get('trading')
                    ?.resyncNow(part, connectionAccountId?.toLowerCase())
            }
        }
    }

    // ----------------------------------------------------------------------------------------------------------- lifecycle

    private endpoint(name: StreamEndpointName): Endpoint {
        let loop = this.loops.get(name)

        if (loop === undefined) {
            // only called once the transport is resolved
            loop = new Endpoint(name, this, this.transport!)
            this.loops.set(name, loop)
            this.active++
            void loop.run().then(
                () => this.loopEnded(),
                error => {
                    this.failure ??= asError(error)
                    this.loopEnded()
                },
            )
        }

        return loop
    }

    private transport: Transport | undefined

    /**
     * Connects and runs until the stream ends: resolves when it is closed or every endpoint has stopped for good, rejects with the
     * error that stopped it (`StreamClosedError`, an `AuthenticationError` for a refused token, ...). Use it with `on()`;
     * a `for await` loop starts the stream by itself.
     */
    start(): Promise<void> {
        if (!this.started) {
            this.started = true
            void transportFor(this.options).then(
                transport => {
                    this.transport = transport

                    if (this.closing) {
                        return
                    }

                    for (const name of new Set(
                        [...this.parts.values()]
                            .flat()
                            .map(part => part.endpoint),
                    )) {
                        this.endpoint(name)
                    }
                },
                error => this.finish(asError(error)),
            )
        }

        return this.finished
    }

    /** Forgets an endpoint that ended without an error, so that the next subscribe opens it afresh. @internal */
    retire(name: StreamEndpointName): void {
        this.loops.delete(name)
    }

    /** @internal */
    failed(error: Error): void {
        this.failure ??= error
    }

    private loopEnded(): void {
        if (--this.active === 0 && this.started) {
            this.finish(this.failure)
        }
    }

    private finish(error?: Error): void {
        if (this.ended) {
            return
        }

        this.ended = true
        this.failure ??= error
        // A signal may outlive the stream, a process-wide shutdown signal for one: it must not keep the stream alive.
        this.options.signal?.removeEventListener('abort', this.aborted)

        void Promise.all(this.draining).then(() => {
            if (this.failure === undefined) {
                this.resolveFinished()
            } else {
                this.rejectFinished(this.failure)
            }
        })

        this.release()
    }

    /** Hands the end to the readers: the unread events first, then the end (or the error). */
    private release(): void {
        while (this.waiters.length > 0) {
            const waiter = this.waiters.shift()!

            if (this.failure !== undefined && !this.failureDelivered) {
                this.failureDelivered = true
                waiter.reject(this.failure)
            } else {
                waiter.resolve({ value: undefined, done: true })
            }
        }
    }

    /**
     * Ends the stream: closes the sockets (code 1000), cancels the timers, the waits of the back-off and the session being opened, and
     * ends the iteration. It is idempotent and resolves when everything is released.
     */
    async close(): Promise<void> {
        if (!this.closing) {
            this.items.clear()
            this.unread.clear()
            this.pending.clear()
            this.halt()

            if (!this.started || this.active === 0) {
                this.started = true
                this.finish()
            }
        }

        await this.finished.catch(() => undefined)
    }

    /** Waits a short while for a socket that was told to close, then terminates it where it can be. @internal */
    drain(socket: WebSocketLike): void {
        if (socket.readyState === undefined || socket.readyState === 3) {
            return
        }

        const drained: Promise<void> = new Promise<void>(resolve => {
            const done = (): void => {
                this.time.clearTimeout(timer)
                socket.removeEventListener('close', done)
                this.draining.delete(drained)
                resolve()
            }
            const timer = this.time.setTimeout(() => {
                socket.terminate?.()
                done()
            }, CLOSE_GRACE)
            socket.addEventListener('close', done)
        })

        this.draining.add(drained)
    }

    /** Stops every endpoint and the session being opened; unread events are kept. @internal */
    halt(): void {
        this.closing = true
        this.controller.abort()

        for (const loop of this.loops.values()) {
            loop.stop()
        }
    }

    // ------------------------------------------------------------------------------------------------------------- events

    /** Listens to events of a `type` (`'quote'`, `'order'`, `'stream.reconnecting'`, ...) or to all of them (`'*'`). Call `start()` to run the stream. */
    on<T extends StreamEvent['type']>(
        type: T,
        listener: (event: Extract<StreamEvent, { type: T }>) => void,
    ): this
    on(type: '*', listener: (event: StreamEvent) => void): this
    on(type: string, listener: (event: never) => void): this {
        const set = this.listeners.get(type) ?? new Set()
        set.add(listener as Listener)
        this.listeners.set(type, set)

        return this
    }

    off(
        type: StreamEvent['type'] | '*',
        listener: (event: never) => void,
    ): this {
        this.listeners.get(type)?.delete(listener as Listener)

        return this
    }

    /** @internal */
    emit(event: StreamEvent): void {
        for (const set of [
            this.listeners.get(event.type),
            this.listeners.get('*'),
        ]) {
            for (const listener of set ?? []) {
                // A listener that fails must not stop the stream, or hold up the frames when it is `async`.
                attempt(
                    () => listener(event),
                    error => this.listenerFailed(error),
                )
            }
        }

        if (this.iterating && !this.ended) {
            this.enqueue(event)
        }
    }

    /** `onListenerError`, else an uncaught error, as an EventEmitter does; so is what `onListenerError` itself throws or rejects. */
    private listenerFailed(error: unknown): void {
        const report = this.options.onListenerError

        if (report === undefined) {
            uncaught(error)

            return
        }

        attempt(() => report(error), uncaught)
    }

    /** The address of a session's endpoint, with the scheme, host and port of the gateway when one is set; its path follows the gateway's path prefix. @internal */
    addressOf(address: string): string {
        if (this.gateway === undefined) {
            return address
        }

        const url = new URL(address)
        url.protocol = this.gateway.protocol
        // Setting a host without a port would keep the port the address had.
        url.port = ''
        url.host = this.gateway.host
        url.pathname = this.gateway.prefix + url.pathname

        return url.toString()
    }

    private enqueue(event: StreamEvent): void {
        if (BOUNDARIES.has(event.type)) {
            this.pending.clear()
        }

        const waiter = this.waiters.shift()

        if (waiter !== undefined) {
            waiter.resolve({ value: event, done: false })

            return
        }

        const key =
            event.type === 'quote'
                ? JSON.stringify([
                      event.endpoint,
                      event.source?.connectionAccountId ?? event.source?.source,
                      event.data?.symbol,
                      // As the server sent them, which need not be what the type says.
                      Array.isArray(event.subscriptions)
                          ? event.subscriptions.filter(isName).sort()
                          : undefined,
                  ])
                : undefined
        const held = key === undefined ? undefined : this.pending.get(key)

        if (held !== undefined) {
            held.event = event // the unread quote of this symbol is replaced by the newer one

            return
        }

        if (DATA.has(event.type) && 'endpoint' in event) {
            const unread = this.unread.get(event.endpoint) ?? 0

            if (unread >= (this.options.maxQueue ?? 1000)) {
                this.overflow(event.endpoint)

                return
            }

            this.unread.set(event.endpoint, unread + 1)
        }

        const entry: Held = key === undefined ? { event } : { event, key }
        this.items.push(entry)

        if (key !== undefined) {
            this.pending.set(key, entry)
        }
    }

    /** An endpoint's data piles up unread: drop it, say so, and reconnect the endpoint for fresh snapshots. */
    private overflow(endpoint: StreamEndpointName): void {
        const removed = this.items.removeWhere(
            held =>
                'endpoint' in held.event &&
                held.event.endpoint === endpoint &&
                DATA.has(held.event.type),
        )

        for (const held of removed) {
            if (held.key !== undefined) {
                this.pending.delete(held.key)
            }
        }

        this.unread.delete(endpoint)
        // Emitted, not only queued, so the listeners of `on()` hear it too.
        this.emit({
            type: 'stream.gap',
            endpoint,
            dropped: removed.length + 1,
        })
        this.loops.get(endpoint)?.reset()
    }

    // ------------------------------------------------------------------------------------------------------------ iterator

    [Symbol.asyncIterator](): this {
        this.iterating = true
        void this.start()

        return this
    }

    async next(): Promise<IteratorResult<StreamEvent>> {
        this[Symbol.asyncIterator]()
        const held = this.items.shift()

        if (held !== undefined) {
            const { event } = held

            if (DATA.has(event.type) && 'endpoint' in event) {
                this.unread.set(
                    event.endpoint,
                    this.unread.get(event.endpoint)! - 1,
                )
            }

            // A later quote of the same key may be the one waiting by now.
            if (held.key !== undefined && this.pending.get(held.key) === held) {
                this.pending.delete(held.key)
            }

            return { value: held.event, done: false }
        }

        if (this.ended) {
            if (this.failure !== undefined && !this.failureDelivered) {
                this.failureDelivered = true
                throw this.failure
            }

            return { value: undefined, done: true }
        }

        return new Promise((resolve, reject) =>
            this.waiters.push({ resolve, reject }),
        )
    }

    /** Leaving a `for await` loop (break, return, throw) closes the stream. */
    async return(): Promise<IteratorResult<StreamEvent>> {
        await this.close()

        return { value: undefined, done: true }
    }
}

// --------------------------------------------------------------------------------------------------------------- commands

/**
 * The gateway takes 20 commands at once, then 10 a second, refuses the rest with `limit_exceeded`, and closes a socket it has
 * refused too often: a connection writes fewer than that. Pings are not counted.
 */
const COMMAND_BURST = 15
const COMMAND_INTERVAL_MS = 125

/** Makes a command when its turn has come: undefined when there is nothing left to say. */
type Command = () => object | undefined

/** Writes the commands of one connection in order, at the pace the gateway takes them. Only the commands wait. */
class CommandQueue {
    private readonly waiting: Command[] = []
    private urgent: Command | undefined
    private allowance = COMMAND_BURST
    private refilledAt: number
    private timer: unknown
    private stopped = false

    constructor(
        private readonly clock: StreamClock,
        private readonly write: (command: object) => void,
    ) {
        this.refilledAt = clock.now()
    }

    push(command: Command): void {
        this.waiting.push(command)
        this.flush()
    }

    /** Ahead of those that wait, and in place of an earlier one given here: for `reauthorize`, whose ticket expires. */
    first(command: Command): void {
        this.urgent = command
        this.flush()
    }

    stop(): void {
        this.stopped = true
        this.clock.clearTimeout(this.timer)
    }

    private flush(): void {
        if (this.stopped || this.timer !== undefined) {
            return
        }

        this.refill()

        while (this.urgent !== undefined || this.waiting.length > 0) {
            if (this.allowance === 0) {
                this.timer = this.clock.setTimeout(
                    () => {
                        this.timer = undefined
                        this.flush()
                    },
                    this.refilledAt + COMMAND_INTERVAL_MS - this.clock.now(),
                )

                return
            }

            const next = this.urgent ?? this.waiting.shift()!

            if (next === this.urgent) {
                this.urgent = undefined
            }

            const command = next()

            if (command !== undefined) {
                this.allowance--
                this.write(command)
            }
        }
    }

    private refill(): void {
        const now = this.clock.now()
        const passed = Math.floor((now - this.refilledAt) / COMMAND_INTERVAL_MS)

        this.allowance = Math.min(
            COMMAND_BURST,
            this.allowance + Math.max(passed, 0),
        )
        // A full allowance counts from now, and so does a clock that was set back.
        this.refilledAt =
            this.allowance === COMMAND_BURST || passed < 0
                ? now
                : this.refilledAt + passed * COMMAND_INTERVAL_MS
    }
}

// --------------------------------------------------------------------------------------------------------------- endpoint

/** One endpoint, for good: new session, connect, hello, subscribe, ping, renew, and reconnect with a back-off. */
class Endpoint {
    private connection:
        | { commands: CommandQueue; end(outcome: Outcome): void }
        | undefined
    private wake: (() => void) | undefined
    private subscribeCounter = 0
    private everConnected = false
    /** The connection has said `hello` and been sent the subscriptions: only then is a new one sent at once. */
    private subscribed = false

    constructor(
        private readonly name: StreamEndpointName,
        private readonly hub: Stream,
        private readonly transport: Transport,
    ) {}

    private get options(): StreamOptions {
        return this.hub.options
    }

    subscribeNow(part: Part): void {
        // Before `hello` it is not sent here: it goes with the others when `hello` arrives.
        if (this.subscribed) {
            this.queueSubscribe(part)
        }
    }

    unsubscribeNow(part: Part): void {
        part.withdrawn = true

        if (part.serverId !== undefined) {
            const command = {
                op: 'unsubscribe',
                id: `u${++this.subscribeCounter}`,
                subscription_id: part.serverId,
            }

            this.connection?.commands.push(() => command)
        }
    }

    resyncNow(part: Part, connectionAccountId: string | undefined): void {
        if (part.serverId !== undefined) {
            const command = {
                op: 'resync',
                id: `y${++this.subscribeCounter}`,
                subscription_id: part.serverId,
                ...(connectionAccountId === undefined
                    ? {}
                    : { connection_account_id: connectionAccountId }),
            }

            this.connection?.commands.push(() =>
                part.withdrawn === true ? undefined : command,
            )
        }
    }

    /** Ends the current connection and the wait of the back-off; the loop then sees that the stream is closing. */
    stop(): void {
        this.connection?.end({
            code: 1000,
            reason: 'client closing',
            stayedUp: true,
        })
        this.wake?.()
    }

    /** Drops the connection (a consumer too slow): the loop reconnects. */
    reset(): void {
        this.connection?.end({
            code: 1008,
            reason: 'slow consumer',
            stayedUp: false,
        })
    }

    /** A part withdrawn, or left with nothing, while it waits is never written; one that is narrowed is written as it is then. */
    private queueSubscribe(part: Part): void {
        part.queued = true
        // From now on it is waiting, not refused: a refusal of another one must not end the stream.
        part.refused = false
        this.connection?.commands.push(() => {
            delete part.queued

            return part.withdrawn === true || part.emptied === true
                ? undefined
                : this.subscribeCommand(part)
        })
    }

    private subscribeCommand(part: Part): Record<string, unknown> {
        const id = `s${++this.subscribeCounter}`
        this.pendingIds.set(id, part)
        part.sent = true
        part.sentAccounts = JSON.stringify(part.command['accounts'])

        return { op: 'subscribe', id, ...part.command }
    }

    private pendingIds = new Map<string, Part>()

    /** The accounts, as `id mode`, that may be streamed now, and every id and pair ever listed to this endpoint. */
    private listed = new Set<string>()
    private readonly everListed = new Set<string>()

    /**
     * The accounts of a `hello`: an id, or an id and mode, an earlier connection listed and this one does not was removed in between. A part that would
     * be left with nothing is sent as it was, so that the refusal tells the caller.
     */
    private greeted(accounts: unknown): Part[] {
        const modes = accountModes(accounts)
        const keys = new Set(accountKeys(modes))
        const gone = new Set([...this.everListed].filter(key => !keys.has(key)))

        this.listed = new Set(modes.map(([id, mode]) => `${id} ${mode}`))
        keys.forEach(key => this.everListed.add(key))

        return this.hub
            .partsOf(this.name)
            .filter(
                part =>
                    (part.sent === true || part.queued === true) &&
                    !narrow(part, gone),
            )
    }

    /**
     * `access.changed`: what is subscribed again after a reconnect names only the accounts that are left, as the gateway has already
     * narrowed what it holds. An account that comes back is not restored.
     */
    private accessChanged(added: unknown, removed: unknown): void {
        for (const [id, mode] of accountModes(removed)) {
            this.listed.delete(`${id} ${mode}`)
        }

        for (const [id, mode] of accountModes(added)) {
            this.listed.add(`${id} ${mode}`)
        }

        accountKeys(accountModes(added)).forEach(key =>
            this.everListed.add(key),
        )

        // An id is still listed while any of its modes is.
        const left = new Set(
            [...this.listed].flatMap(pair => [pair, pair.split(' ')[0]!]),
        )
        const gone = new Set(
            accountKeys(accountModes(removed)).filter(key => !left.has(key)),
        )

        for (const part of this.hub.partsOf(this.name)) {
            if (
                (part.sent === true || part.queued === true) &&
                !narrow(part, gone)
            ) {
                part.emptied = true
                this.hub.forget(part)
            }
        }
    }

    /**
     * Whether an `error` answered a subscribe that `access.changed` overtook: it reached the gateway after the change, so it is
     * sent again without the removed accounts, or not at all when nothing is left, and is no refusal to report.
     */
    private overtaken(message: { id?: string; code: string }): boolean {
        const part =
            message.id === undefined
                ? undefined
                : this.pendingIds.get(message.id)

        if (
            part === undefined ||
            message.code !== 'not_found' ||
            (part.emptied !== true &&
                part.sentAccounts === JSON.stringify(part.command['accounts']))
        ) {
            return false
        }

        this.pendingIds.delete(message.id!)

        if (part.emptied !== true && part.withdrawn !== true) {
            this.queueSubscribe(part)
        }

        return true
    }

    /** The error that ends the stream when an `error` answered a subscribe and no subscription is left, else undefined. */
    private refusalOf(message: {
        id?: string
        code: string
        message?: string
    }): StreamSubscriptionRefusedError | undefined {
        const part =
            message.id === undefined
                ? undefined
                : this.pendingIds.get(message.id)

        if (part === undefined) {
            return undefined
        }

        this.pendingIds.delete(message.id!)
        part.refused = true

        if (part.withdrawn === true || !this.hub.nothingSubscribed) {
            return undefined
        }

        const channels = part.command['channels'] as StreamChannelName[]
        const symbols = part.command['symbols'] as string[] | undefined
        // The server's words are interpolated only when they are words: an object there would throw out of the socket handler.
        const code = typeof message.code === 'string' ? message.code : 'unknown'
        const text =
            typeof message.message === 'string' ? message.message : code

        return new StreamSubscriptionRefusedError(
            `The ${this.name} stream refused subscription ${part.local} (${channels.join(', ')}${
                symbols === undefined ? '' : ` of ${symbols.join(', ')}`
            }): ${text} (${code}). No other subscription is left, so the stream ended.`,
            this.name,
            part.local,
            channels,
            code,
        )
    }

    private emit(event: SyntheticEvent): void {
        this.hub.emit(event)
    }

    async run(): Promise<void> {
        let attempt = 0
        let refusals = 0

        for (;;) {
            if (this.hub.isClosing) {
                return
            }

            const outcome = await this.connectOnce()

            if (this.hub.isClosing) {
                return
            }

            if (outcome.stayedUp) {
                attempt = 0
            }

            if (outcome.reachedHello === true) {
                refusals = 0
            }

            const status = outcome.handshakeStatus

            if (
                status !== undefined &&
                status >= 400 &&
                status < 500 &&
                status !== 408 &&
                status !== 429
            ) {
                // A 401 may be an expired or used ticket: one more try with a fresh session. Any other refusal, and a second one, ends the stream.
                refusals++

                if (status !== 401 || refusals > 1) {
                    outcome.stop = {
                        cause: 'handshake-refused',
                        error: new StreamClosedError(
                            `The ${this.name} stream was refused by the gateway: HTTP ${status}${
                                refusals > 1 && status === 401
                                    ? ' twice in a row'
                                    : ''
                            }. Check the token and its scopes.`,
                            this.name,
                            undefined,
                            outcome.error,
                            status,
                        ),
                    }
                }
            }

            const stop = this.stopFor(outcome)

            if (stop !== undefined) {
                // Before the event: a listener of it may subscribe again.
                if (stop.error === undefined) {
                    this.hub.retire(this.name)
                }

                // Before the event too: an endpoint that ends alone can be subscribed again from its listener.
                const alone =
                    stop.cause === 'no-scope' && this.hub.drop(this.name)

                if (stop.error !== undefined && !alone) {
                    // Every other error is final for the whole stream: the other endpoint ends now, and the events read before stay for
                    // the reader. Before the event, so that a listener of it cannot subscribe to a stream that is ending.
                    this.hub.failed(stop.error)
                    this.hub.halt()
                }

                this.emit({
                    type: 'stream.closed',
                    endpoint: this.name,
                    code: outcome.code,
                    reason: outcome.reason,
                    cause: stop.cause,
                    ...(stop.error === undefined ? {} : { error: stop.error }),
                })

                return
            }

            attempt++
            const delayMs = this.backoff(outcome, attempt)

            this.emit({
                type: 'stream.reconnecting',
                endpoint: this.name,
                attempt,
                delayMs,
                code: outcome.code,
                reason: outcome.reason,
                ...(outcome.error === undefined
                    ? {}
                    : { error: outcome.error }),
            })

            // A listener may have closed the stream: there was no wait to cancel yet.
            if (this.hub.isClosing) {
                return
            }

            await this.sleep(delayMs)
        }
    }

    private stopFor(
        outcome: Outcome,
    ): { cause: ClosedEvent['cause']; error?: Error } | undefined {
        if (outcome.stop !== undefined) {
            return outcome.stop
        }

        switch (outcome.code) {
            case 4403:
                return {
                    cause: 'access-removed',
                    error: new StreamClosedError(
                        `The ${this.name} stream was closed: access was removed (close 4403). Check the token and its scopes.`,
                        this.name,
                        4403,
                    ),
                }
            case 4400:
                return {
                    cause: 'protocol-error',
                    error: new StreamClosedError(
                        `The ${this.name} stream was closed for a protocol error (close 4400): ${outcome.reason || 'a frame the server could not read'}.`,
                        this.name,
                        4400,
                    ),
                }
            case 4410:
                // Idle: connect again while there is something to watch.
                return this.hub
                    .partsOf(this.name)
                    .some(part => part.refused !== true)
                    ? undefined
                    : { cause: 'idle' }
            case 4409:
                return this.options.reconnectOnReplaced === true
                    ? undefined
                    : {
                          cause: 'replaced',
                          error: new StreamReplacedError(
                              `The ${this.name} stream was closed: a newer connection replaced this one (close 4409).`,
                              this.name,
                              4409,
                          ),
                      }
            default:
                return undefined
        }
    }

    private backoff(outcome: Outcome, attempt: number): number {
        const base = this.options.backoffBaseMs ?? 1000
        const max = this.options.backoffMaxMs ?? 30_000
        const random = this.hub.jitter
        const exponential = Math.min(max, base * 2 ** (attempt - 1))
        let wait: number

        if (outcome.goodbyeMs !== undefined) {
            // What the server asked, but never less than the back-off of this attempt, and an hour at most: a timer fires at once
            // for a delay it cannot hold.
            wait = Math.max(
                Math.min(
                    outcome.goodbyeMs + random() * outcome.goodbyeMs * 1.5,
                    LONGEST_RETRY_AFTER,
                ),
                exponential + random() * base,
            )
        } else if (outcome.retryAfterMs !== undefined) {
            // What the server asked, but never less than the back-off of this attempt: a server that keeps saying 1 s is not hammered.
            wait =
                Math.max(
                    Math.min(outcome.retryAfterMs, LONGEST_RETRY_AFTER),
                    exponential,
                ) +
                random() * base
        } else {
            wait = exponential + random() * base
        }

        return Math.round(Math.max(MIN_RECONNECT_WAIT, wait))
    }

    /** A wait that `stop()` interrupts. */
    private sleep(milliseconds: number): Promise<void> {
        return new Promise(resolve => {
            const clock = this.hub.time
            const handle = clock.setTimeout(() => {
                this.wake = undefined
                resolve()
            }, milliseconds)

            this.wake = () => {
                this.wake = undefined
                clock.clearTimeout(handle)
                resolve()
            }
        })
    }

    private async connectOnce(): Promise<Outcome> {
        let session: StreamingSession

        try {
            session = await this.hub.session(this.name)

            if (session?.endpoints == null) {
                throw new ApiError(
                    'The API answered something other than a streaming session.' +
                        BODY_LEFT_OUT,
                    { code: 'unexpected_response' },
                )
            }
        } catch (error) {
            const cause = asError(error)

            if (this.hub.isClosing) {
                return { code: 1000, reason: 'client closing', stayedUp: false }
            }

            const retryAfter =
                error instanceof ApiError ? error.retryAfter : undefined

            return {
                code: 1006,
                reason: `session: ${cause.message}`,
                error: cause,
                ...(retryAfter === undefined
                    ? {}
                    : { retryAfterMs: retryAfter * 1000 }),
                // A client that cannot make its first call (a token provider that fails) is not fixed by asking again; once the
                // stream has connected, the provider is asked again with the back-off.
                ...(isRefused(error) ||
                (error instanceof ConfigurationError && !this.hub.connected)
                    ? {
                          stop: {
                              cause: 'session-refused' as const,
                              error: cause,
                          },
                      }
                    : {}),
                stayedUp: false,
            }
        }

        const endpoint = session.endpoints[this.name] ?? undefined

        if (endpoint === undefined) {
            const error = new StreamClosedError(
                this.name === 'trading'
                    ? "The session has no trading endpoint, so orders and positions cannot be streamed: the token lacks the scope stream:trading, or none of its accounts carries orders and positions (a TradersPost Paper account carries quotes only; a broker's own paper account streams orders). Poll orders and positions over REST. Quotes need no trading endpoint."
                    : 'The token cannot stream on the market endpoint: it lacks the scope stream:market.',
                this.name,
            )

            return {
                code: 0,
                reason: 'no scope',
                stop: { cause: 'no-scope', error },
                stayedUp: false,
            }
        }

        if (this.hub.isClosing) {
            return { code: 1000, reason: 'client closing', stayedUp: false }
        }

        let socket: WebSocketLike

        try {
            const url = this.hub.addressOf(endpoint.url)
            const extra = this.options.webSocketOptions
            const header =
                (this.options.ticketIn ??
                    (this.transport.header || extra !== undefined
                        ? 'header'
                        : 'subprotocol')) === 'header'

            // `maxPayload` is `ws`'s; the global `WebSocket` ignores the third argument.
            const limit = { maxPayload: MAX_MESSAGE_SIZE }

            socket = header
                ? new this.transport.create(url, [session.subprotocol], {
                      ...limit,
                      ...extra,
                      headers: {
                          ...(extra?.['headers'] as
                              | Record<string, string>
                              | undefined),
                          Authorization: `Bearer ${endpoint.ticket}`,
                      },
                  })
                : new this.transport.create(
                      url,
                      [session.subprotocol, `ticket.${endpoint.ticket}`],
                      { ...limit, ...extra },
                  )
        } catch (error) {
            // What the constructor says can quote the address and the subprotocols, the ticket among them.
            return {
                code: 1006,
                reason: 'could not connect',
                error: new Error(
                    `The WebSocket could not be created: ${asError(error).name}.`,
                ),
                stayedUp: false,
            }
        }

        return this.drive(socket)
    }

    /** Runs one connection to its end. */
    private drive(socket: WebSocketLike): Promise<Outcome> {
        const clock = this.hub.time
        const options = this.options
        // A timer fires at once for a delay it cannot hold, `Infinity` included.
        const pingMs = Math.min(
            options.pingIntervalMs ?? 20_000,
            MAX_TIMER_DELAY,
        )
        const silenceMs = options.silenceTimeoutMs ?? 60_000
        const leadMs = options.renewLeadMs ?? 180_000
        const reconnected = this.everConnected

        return new Promise<Outcome>(resolve => {
            let settled = false
            let ready = false
            let lastSeen = clock.now()
            let openedAt = lastSeen
            let goodbyeMs: number | undefined
            let handshake:
                | { status: number | undefined; retryAfter: number | undefined }
                | undefined
            let pingTimer: unknown
            let silenceTimer: unknown
            let renewTimer: unknown
            let counter = 0
            let failedRenewals = 0

            this.pendingIds.clear()

            /** Whether the connection has been ready (since its `hello`) for long enough to count as a success. */
            const stayedUp = (): boolean =>
                ready && clock.now() - openedAt >= STAYED_UP

            const send = (command: object): void => {
                try {
                    socket.send(JSON.stringify(command))
                } catch {
                    // the socket is closing: its close event ends the connection
                }
            }

            const commands = new CommandQueue(clock, send)

            const end = (outcome: Outcome, closeSocket = true): void => {
                if (settled) {
                    return
                }

                settled = true
                clock.clearTimeout(pingTimer)
                clock.clearTimeout(silenceTimer)
                clock.clearTimeout(renewTimer)
                socket.removeEventListener('message', onMessage)
                socket.removeEventListener('close', onClose)
                commands.stop()
                this.connection = undefined
                this.subscribed = false

                for (const part of this.hub.partsOf(this.name)) {
                    delete part.serverId
                }

                if (closeSocket) {
                    try {
                        socket.close(
                            outcome.code === 1000 ? 1000 : 4000,
                            outcome.reason.slice(0, 100),
                        )
                    } catch {
                        // already closed
                    }

                    this.hub.drain(socket)
                }

                resolve(outcome)
            }

            const scheduleRenewal = (expiresAt: unknown): void => {
                clock.clearTimeout(renewTimer)
                const at =
                    expiresAt instanceof Date ? expiresAt.getTime() : Number.NaN
                const left = at - clock.now()

                // An end that is missing, unreadable or past schedules nothing: the server closes the socket when the session
                // ends, and the reconnect opens the next one.
                if (!(left > 0)) {
                    return
                }
                // Never sooner than half the life left: a session shorter than the lead, or a clock ahead, must not loop.
                const wait = Math.max(left - leadMs, left / 2, MIN_RENEW_WAIT)

                renewTimer = clock.setTimeout(() => void renew(), wait)
            }

            const renew = async (): Promise<void> => {
                try {
                    const next = await this.hub.session(this.name)
                    const ticket = next.endpoints[this.name]?.ticket

                    failedRenewals = 0

                    if (ticket === undefined) {
                        throw new Error(
                            `The new session has no ${this.name} endpoint.`,
                        )
                    }

                    if (!settled) {
                        const command = {
                            op: 'reauthorize',
                            id: `r${++counter}`,
                            ticket,
                        }

                        commands.first(() => command)
                    }
                } catch (error) {
                    if (!settled && !this.hub.isClosing) {
                        // A token provider that failed is asked again after the back-off. Any other failed renewal waits for the
                        // reconnect at the end of the session.
                        if (error instanceof ConfigurationError) {
                            renewTimer = clock.setTimeout(
                                () => void renew(),
                                this.backoff(
                                    { code: 1006, reason: '', stayedUp: false },
                                    ++failedRenewals,
                                ),
                            )
                        }

                        this.emit({
                            type: 'stream.renewal_failed',
                            endpoint: this.name,
                            error: asError(error),
                        })
                    }
                }
            }

            const silent = (): boolean => clock.now() - lastSeen >= silenceMs

            const ping = (): void => {
                if (ready) {
                    send({ op: 'ping', id: `p${++counter}` })
                }
            }

            const keepAlive = (): void => {
                pingTimer = clock.setTimeout(() => {
                    if (!settled) {
                        ping()
                        keepAlive()
                    }
                }, pingMs)
            }

            // Silence has a timer of its own, so that no ping interval delays or turns off the detection of a dead connection.
            const watchSilence = (milliseconds: number): void => {
                const wait = Math.min(milliseconds, MAX_TIMER_DELAY)
                const due = clock.now() + wait

                silenceTimer = clock.setTimeout(() => judge(due), wait)
            }

            const judge = (due: number): void => {
                if (settled) {
                    return
                }

                if (!silent()) {
                    watchSilence(lastSeen + silenceMs - clock.now())

                    return
                }

                // A synchronous listener or loop body keeps the socket from being read, and a timer runs first: what arrived is
                // read in one more turn of the event loop. A timer this late says the process was busy, so nothing may have been
                // pinged meanwhile: the server gets one more ping, and time to answer it, before the connection counts as dead.
                const grace = Math.min(pingMs, silenceMs)
                const busy = clock.now() - due > Math.min(1000, grace / 2)

                silenceTimer = clock.setTimeout(() => {
                    if (settled) {
                        return
                    }

                    if (!silent()) {
                        watchSilence(lastSeen + silenceMs - clock.now())
                    } else if (busy) {
                        ping()
                        watchSilence(grace)
                    } else {
                        end({
                            code: 1006,
                            reason: 'silent',
                            stayedUp: stayedUp(),
                            reachedHello: ready,
                        })
                    }
                }, 0)
            }

            const onMessage = (event: { data: unknown }): void => {
                lastSeen = clock.now()

                if (typeof event.data !== 'string') {
                    return
                }

                // UTF-16 units, never more than the bytes of the message.
                if (event.data.length > MAX_MESSAGE_SIZE) {
                    end({
                        code: 1009,
                        reason: 'message too large',
                        stayedUp: stayedUp(),
                        reachedHello: ready,
                    })

                    return
                }

                let raw: unknown

                try {
                    raw = JSON.parse(event.data)
                } catch {
                    this.hub.emit({
                        type: 'unknown',
                        endpoint: this.name,
                        raw: event.data,
                    })

                    return
                }

                const type =
                    typeof raw === 'object' && raw !== null
                        ? (raw as { type?: unknown }).type
                        : undefined

                if (typeof type !== 'string' || !KNOWN.has(type)) {
                    if (type !== 'pong') {
                        this.hub.emit({
                            type: 'unknown',
                            endpoint: this.name,
                            ...(typeof type === 'string'
                                ? { messageType: type }
                                : {}),
                            raw,
                        })
                    }

                    return
                }

                const message = decode(type, raw as Record<string, unknown>)

                if (message === undefined) {
                    this.hub.emit({
                        type: 'unknown',
                        endpoint: this.name,
                        messageType: type,
                        raw,
                    })

                    return
                }

                if (message.type === 'hello') {
                    ready = true
                    openedAt = clock.now()
                    this.everConnected = true
                    this.hub.connected = true
                    // Before the event: a listener of it may subscribe.
                    const last = this.greeted(message.accounts)
                    this.hub.emit({ ...message, endpoint: this.name })

                    // A listener may have closed the stream: nothing more is said, sent or scheduled then.
                    if (settled) {
                        return
                    }

                    this.hub.emit({
                        type: 'stream.connected',
                        endpoint: this.name,
                        sessionId: message.sessionId,
                        reconnected,
                    })

                    if (settled) {
                        return
                    }

                    for (const part of this.hub.partsOf(this.name)) {
                        this.queueSubscribe(part)

                        if (last.includes(part)) {
                            this.hub.forget(part)
                        }
                    }

                    this.subscribed = true

                    scheduleRenewal(message.expiresAt)

                    return
                }

                if (message.type === 'reauthorized') {
                    scheduleRenewal(message.expiresAt)
                } else if (message.type === 'goodbye') {
                    goodbyeMs =
                        typeof message.reconnectAfterMs === 'number'
                            ? message.reconnectAfterMs
                            : undefined
                } else if (message.type === 'subscribed') {
                    const part =
                        message.id === undefined
                            ? undefined
                            : this.pendingIds.get(message.id)

                    if (part !== undefined) {
                        this.pendingIds.delete(message.id!)
                        part.serverId = message.subscriptionId

                        if (part.withdrawn === true) {
                            this.unsubscribeNow(part)
                        }
                    }
                } else if (message.type === 'access.changed') {
                    this.accessChanged(message['added'], message['removed'])
                } else if (
                    message.type === 'error' &&
                    this.overtaken(message)
                ) {
                    return
                }

                this.hub.emit({ ...message, endpoint: this.name })

                if (message.type === 'error') {
                    const error = this.refusalOf(message)

                    if (error !== undefined) {
                        end({
                            code: 1000,
                            reason: 'subscription refused',
                            stop: { cause: 'subscription-refused', error },
                            stayedUp: false,
                        })
                    }
                }
            }

            const onClose = (event: {
                code?: number
                reason?: string
            }): void => {
                end(
                    {
                        code:
                            typeof event.code === 'number' ? event.code : 1006,
                        reason: event.reason ?? '',
                        ...(goodbyeMs === undefined ? {} : { goodbyeMs }),
                        ...(handshake?.retryAfter === undefined
                            ? {}
                            : { retryAfterMs: handshake.retryAfter * 1000 }),
                        ...(handshake === undefined
                            ? {}
                            : {
                                  error: new Error(
                                      `The server refused the connection: HTTP ${handshake.status}.`,
                                  ),
                              }),
                        stayedUp: stayedUp(),
                        reachedHello: ready,
                        ...(handshake?.status === undefined
                            ? {}
                            : { handshakeStatus: handshake.status }),
                    },
                    false,
                )
            }

            // An error event always comes with a close event; this keeps `ws` from throwing it as an uncaught error.
            socket.addEventListener('error', () => undefined)
            socket.addEventListener('message', onMessage)
            socket.addEventListener('close', onClose)
            socket.on?.('unexpected-response', (request, response) => {
                const header = response.headers['retry-after']

                handshake = {
                    status: response.statusCode,
                    retryAfter: retryAfterSeconds(
                        (Array.isArray(header) ? header[0] : header) ?? null,
                    ),
                }
                response.resume?.()
                request.destroy?.()
                onClose({
                    code: 1006,
                    reason: `handshake refused: HTTP ${response.statusCode}`,
                })
            })

            this.connection = {
                commands,
                // Asked from outside (a slow reader, a close): whether it stayed up is the connection's to say.
                end: outcome =>
                    end({
                        ...outcome,
                        stayedUp: stayedUp(),
                        reachedHello: ready,
                    }),
            }
            keepAlive()
            watchSilence(silenceMs)
        })
    }
}

/** @internal */
/**
 * The gateway of `gatewayUrl`: a scheme (`ws`, `wss`, `http`, `https`), a host, a port and an optional path, which prefixes the
 * path of every stream address (without its trailing slash).
 *
 * @throws ConfigurationError when the value is anything else, a configuration error.
 */
export function parseGatewayUrl(value: string): {
    protocol: 'ws:' | 'wss:'
    host: string
    prefix: string
} {
    let url: URL

    try {
        url = new URL(value)
    } catch {
        throw new ConfigurationError(
            'gatewayUrl must be a URL such as wss://relay.internal:8443.',
        )
    }

    if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) {
        throw new ConfigurationError(
            `gatewayUrl must use ws, wss, http or https, not ${url.protocol.replace(':', '')}.`,
        )
    }

    if (
        url.username !== '' ||
        url.password !== '' ||
        url.search !== '' ||
        url.hash !== '' ||
        /[?#]/.test(value)
    ) {
        throw new ConfigurationError(
            'gatewayUrl is a scheme, host, port and optional path only: no query, credentials or fragment.',
        )
    }

    return {
        protocol:
            url.protocol === 'ws:' || url.protocol === 'http:' ? 'ws:' : 'wss:',
        host: url.host,
        prefix: url.pathname.replace(/\/+$/, ''),
    }
}

export function createStream(
    openSession: (signal: AbortSignal) => Promise<StreamingSession>,
    options?: StreamOptions,
    gatewayUrl?: string,
): Stream {
    return new Stream(openSession, options, gatewayUrl)
}
