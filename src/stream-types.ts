import type { Order } from '../generated/src/models/Order'
import type { Position } from '../generated/src/models/Position'
import type { Quote } from '../generated/src/models/Quote'

/**
 * The messages of the streaming API, named and typed the way the REST answers are: camelCase names (`connectionAccountId`,
 * `brokerSlug`), times as `Date`, decimals as strings, and the `order`, `position` and `quote` of a message are the REST models
 * `Order`, `Position` and `Quote` themselves, so the code that reads a REST answer reads a streamed one. A value the SDK does not
 * know stays what it is. (The wire spells the names with underscores, as the Stream messages page of the docs shows: the SDK
 * converts them for you.)
 */

/** A closed set the API may grow: the members are typed, any other value the server sends is kept as it is. */
export type Tolerant<T extends string> = T | (string & {})

export type StreamEndpointName = 'market' | 'trading'
export type StreamChannelValue = Tolerant<'quotes' | 'orders' | 'positions'>
export type AccountMode = Tolerant<'paper' | 'live'>

/** Where a quote or an event came from: a connection account of yours, or a market data source of TradersPost. */
export interface StreamSource {
    connectionAccountId?: string
    mode?: AccountMode
    brokerSlug?: string
    platformBrokerSlug?: string
    /** The id of a market data source (`massive`), when the quote is not from an account. */
    source?: string
}

export interface HelloAccount {
    connectionAccountId: string
    mode: AccountMode
    brokerSlug: string
    platformBrokerSlug: string
    channels: StreamChannelValue[]
}

export interface HelloMessage {
    type: 'hello'
    ts: Date
    protocol: string
    sessionId: string
    /** When the session of this socket ends unless it is renewed (the SDK renews it for you). */
    expiresAt: Date
    heartbeatIntervalMs: number
    limits: {
        maxSubscriptions: number
        maxSymbols: number
        maxMessageBytes: number
    }
    accounts: HelloAccount[]
    sources?: { source: string; channels: StreamChannelValue[] }[]
}

export interface SubscribedMessage {
    type: 'subscribed'
    id?: string
    subscriptionId: string
    accounts?: unknown[]
    rejectedSymbols?: { symbol: string; reason?: string; code?: string }[]
    minIntervalMs?: number
}

export interface UnsubscribedMessage {
    type: 'unsubscribed'
    id?: string
    subscriptionId?: string
}

export interface ModifiedMessage {
    type: 'modified'
    id?: string
    subscriptionId?: string
    [field: string]: unknown
}

export interface QuoteMessage {
    type: 'quote'
    ts: Date
    subscriptions: string[]
    source: StreamSource
    /** The quote, in the shape of `client.quotes.get()`. */
    data: Quote
}

/** What one fill of an order was. */
export interface OrderFill {
    /** The broker's id of the execution. */
    executionId?: string
    /** The quantity of this fill, a decimal string. */
    quantity: string
    /** The price of this fill, a decimal string. */
    price: string
    [field: string]: unknown
}

/** What changed on an order. */
export type OrderEvent = Tolerant<
    | 'created'
    | 'updated'
    | 'partially_filled'
    | 'filled'
    | 'canceled'
    | 'rejected'
    | 'expired'
    | 'replaced'
>

/** The complete order after a change, as `client.orders.get()` shows it. The wire carries it as `data`; the SDK names it `order`. */
export interface OrderMessage {
    type: 'order'
    ts: Date
    seq?: number
    subscriptions?: string[]
    connectionAccountId?: string
    mode?: AccountMode
    brokerSlug?: string
    platformBrokerSlug?: string
    event: OrderEvent
    order: Order
    /** What filled, when the change was a fill. */
    fill?: OrderFill
    [field: string]: unknown
}

/**
 * A change to one position: not a full `Position` (no market value or profit and loss; compute those from quotes). `closed` is true when
 * the position no longer exists, and `averageEntryPrice` is null when the broker does not say.
 */
export interface PositionChange {
    symbol: string
    assetClass?: string
    side: Tolerant<'long' | 'short'>
    /** Negative for a short, a decimal string. */
    quantity: string
    closed: boolean
    averageEntryPrice?: string | null
}

/** A change to one position. The wire carries it as `data`; the SDK names it `position`. */
export interface PositionMessage {
    type: 'position'
    ts: Date
    seq?: number
    subscriptions?: string[]
    connectionAccountId?: string
    mode?: AccountMode
    brokerSlug?: string
    platformBrokerSlug?: string
    position: PositionChange
    [field: string]: unknown
}

interface SnapshotBase {
    type: 'snapshot'
    ts: Date
    seq: number
    asOf?: Date
    reason?: Tolerant<
        | 'subscribe'
        | 'upstream_reconnected'
        | 'client_requested'
        | 'access_changed'
    >
    part?: number
    parts?: number
    subscriptionId?: string
    connectionAccountId?: string
    [field: string]: unknown
}

/** The full state of the orders of one account; it is whole when `parts` chunks sharing one `seq` have arrived. */
export interface OrdersSnapshotMessage extends SnapshotBase {
    stream: 'orders'
    data: Order[]
}

/** The full state of the positions of one account. */
export interface PositionsSnapshotMessage extends SnapshotBase {
    stream: 'positions'
    data: Position[]
}

export type SnapshotMessage = OrdersSnapshotMessage | PositionsSnapshotMessage

export interface AccountStatusMessage {
    type: 'account.status'
    ts?: Date
    connectionAccountId?: string
    mode?: AccountMode
    brokerSlug?: string
    platformBrokerSlug?: string
    /** The stream the status is about: `quotes`, `orders` or `positions`. */
    channel?: StreamChannelValue
    since?: Date
    state: Tolerant<'connecting' | 'open' | 'reconnecting' | 'closed'>
    [field: string]: unknown
}

export interface SourceStatusMessage {
    type: 'source.status'
    ts?: Date
    source?: string
    state: Tolerant<'connecting' | 'open' | 'reconnecting' | 'closed'>
    [field: string]: unknown
}

export interface AccessChangedMessage {
    type: 'access.changed'
    ts?: Date
    grantVersion?: number
    [field: string]: unknown
}

export interface ReauthorizedMessage {
    type: 'reauthorized'
    id?: string
    expiresAt: Date
}

export interface GoodbyeMessage {
    type: 'goodbye'
    reason?: Tolerant<
        | 'going_away'
        | 'replaced'
        | 'session_expired'
        | 'access_removed'
        | 'idle'
    >
    reconnectAfterMs?: number
}

/** The answer to a command that was refused; the socket stays open. */
export interface ErrorMessage {
    type: 'error'
    id?: string
    code: Tolerant<
        | 'invalid_command'
        | 'limit_exceeded'
        | 'wrong_endpoint'
        | 'insufficient_scope'
        | 'validation_failed'
        | 'not_found'
    >
    message?: string
    [field: string]: unknown
}

/** A message of a type this version of the SDK does not know: never an error, the raw JSON is here for you. */
export interface UnknownMessage {
    type: 'unknown'
    /** The `type` the server sent, when it sent a string. */
    messageType?: string
    raw: unknown
}

export type ServerMessage =
    | HelloMessage
    | SubscribedMessage
    | UnsubscribedMessage
    | ModifiedMessage
    | QuoteMessage
    | OrderMessage
    | PositionMessage
    | SnapshotMessage
    | AccountStatusMessage
    | SourceStatusMessage
    | AccessChangedMessage
    | ReauthorizedMessage
    | GoodbyeMessage
    | ErrorMessage
    | UnknownMessage

/** The stream's own news, which the server never sends. Their `type` starts with `stream.`. */
export interface ConnectedEvent {
    type: 'stream.connected'
    endpoint: StreamEndpointName
    /** The `sessionId` of this socket, for a support request. */
    sessionId: string
    /** `true` for a reconnect: replace what you hold with the snapshots that follow. */
    reconnected: boolean
}

export interface ReconnectingEvent {
    type: 'stream.reconnecting'
    endpoint: StreamEndpointName
    /** The attempt number this wait is for, from 1. */
    attempt: number
    delayMs: number
    /** The close code of the connection that ended; 1006 for one that never opened or went silent. */
    code: number
    reason: string
    /** What the failure was, when the connection or the session never opened. */
    error?: Error
}

export interface ClosedEvent {
    type: 'stream.closed'
    endpoint: StreamEndpointName
    code: number
    reason: string
    /** Why the SDK does not reconnect: 4403 and 4400 are errors, the rest are a decision. */
    cause:
        | 'access-removed'
        | 'protocol-error'
        | 'idle'
        | 'replaced'
        | 'no-scope'
        | 'session-refused'
        | 'subscription-refused'
        | 'handshake-refused'
    /**
     * Set when the endpoint ended with an error. The stream ends with it (it is thrown out of the iterator and rejects `start()`),
     * except for a `no-scope` of an endpoint that only `subscribe()` asked for while something else is subscribed: the rest goes on.
     */
    error?: Error
}

/** Events were dropped because the consumer was too slow: replace what you hold with the snapshots of the reconnect that follows. */
export interface GapEvent {
    type: 'stream.gap'
    endpoint: StreamEndpointName
    dropped: number
}

/** The session could not be renewed; the socket ends with its session and the stream reconnects. */
export interface RenewalFailedEvent {
    type: 'stream.renewal_failed'
    endpoint: StreamEndpointName
    error: Error
}

export type SyntheticEvent =
    | ConnectedEvent
    | ReconnectingEvent
    | ClosedEvent
    | GapEvent
    | RenewalFailedEvent

export type StreamEvent =
    | (ServerMessage & { endpoint: StreamEndpointName })
    | SyntheticEvent
