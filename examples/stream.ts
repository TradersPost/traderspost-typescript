import { createClient, StreamClosedError } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
const client = createClient()

async function main(): Promise<void> {
    // Quotes come from the market endpoint, orders and positions from the trading one: the stream opens what it needs.
    const stream = client.stream({
        subscriptions: [
            {
                channels: ['quotes'],
                symbols: ['AAPL', 'MSFT'],
                minIntervalMs: 250,
            },
            { channels: ['orders', 'positions'] },
        ],
    })

    process.once('SIGINT', () => void stream.close()) // ends the loop below

    try {
        for await (const event of stream) {
            switch (event.type) {
                case 'quote':
                    console.log(
                        event.data.symbol,
                        event.data.bid,
                        event.data.ask,
                    ) // decimals are strings
                    break
                case 'snapshot':
                    console.log(
                        `${event.stream}: ${event.data.length} items, replace what you hold`,
                    )
                    break
                case 'order':
                    console.log('order', event.order.id, event.order.status)
                    break
                case 'stream.reconnecting':
                    console.log(
                        `${event.endpoint} dropped (${event.code}), back in ${event.delayMs} ms`,
                    )
                    break
            }
        }
    } catch (error) {
        if (error instanceof StreamClosedError) {
            console.error(
                `${error.endpoint} stream ended for good (close ${error.closeCode}): check the token's scopes`,
            )
        } else {
            throw error
        }
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
