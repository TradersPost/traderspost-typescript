import {
    createClient,
    NotFoundError,
    OrderSide,
    OrderType,
    ApiError,
    ValidationError,
} from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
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
            orderType: OrderType.Market,
            quantity: '1',
        },
    }

    try {
        // Nothing is placed: this answers what the order would do.
        console.log(await client.orders.previewCreate(order))
    } catch (error) {
        if (error instanceof ValidationError) {
            console.error(error.code, error.errors)
        } else if (error instanceof NotFoundError) {
            console.error('No such account.', error.requestId)
        } else if (error instanceof ApiError) {
            console.error(error.status, error.code, error.message)
        }

        throw error
    }
}

void main()
