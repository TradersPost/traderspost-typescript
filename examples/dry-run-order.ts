import { createClient, OrderSide, OrderTypeValue, ProblemError } from '../src'

const client = createClient({
    token: process.env.TRADERSPOST_TOKEN ?? '',
    baseUrl: process.env.TRADERSPOST_API_URL, // default https://api.traderspost.io
})

async function main(): Promise<void> {
    for await (const strategy of client.paginate(client.strategies.list, {
        owned: true,
    })) {
        console.log(strategy.id, strategy.name)
    }

    const account = process.env.TRADERSPOST_CONNECTION_ACCOUNT_ID

    if (account === undefined) {
        return
    }

    try {
        const answer = await client.orders.create({
            id: account,
            dryRun: true,
            createOrderInput: {
                symbol: 'AAPL',
                side: OrderSide.Buy,
                orderType: OrderTypeValue.Market,
                quantity: '1',
            },
        })

        console.log(answer)
    } catch (error) {
        if (error instanceof ProblemError) {
            console.error(error.status, error.code, error.message)
        }

        throw error
    }
}

void main()
