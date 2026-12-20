import {
    createClient,
    NotFoundError,
    OrderSide,
    OrderTypeValue,
    TradersPostError,
    ValidationError,
} from '../src'

// Reads TRADERSPOST_TOKEN, and TRADERSPOST_BASE_URL (default https://api.traderspost.io, which is production).
const client = createClient()

async function main(): Promise<void> {
    const account = process.env.TRADERSPOST_CONNECTION_ACCOUNT_ID

    if (account === undefined) {
        return
    }

    const order = {
        id: account,
        body: {
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderTypeValue.Market,
            quantity: '1',
        },
    }

    try {
        // Nothing is placed: this answers what the order would do.
        console.log(await client.orders.previewCreate(order))

        // The same request, placed. A retry of this call cannot place a second order: it carries one Idempotency-Key.
        console.log(await client.orders.create(order))
    } catch (error) {
        if (error instanceof ValidationError) {
            console.error(error.code, error.errors)
        } else if (error instanceof NotFoundError) {
            console.error('No such account.', error.requestId)
        } else if (error instanceof TradersPostError) {
            console.error(error.status, error.code, error.message)
        }

        throw error
    }
}

void main()
