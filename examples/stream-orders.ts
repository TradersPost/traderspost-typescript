import { createClient, StreamClosedError } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
const client = createClient()

async function main(): Promise<void> {
    // Orders and positions come from the trading endpoint; the stream opens what it needs and keeps itself connected.
    const stream = client.stream({
        subscriptions: [{ channels: ['orders', 'positions'] }],
    })

    process.once('SIGINT', () => void stream.close()) // ends the loop below

    try {
        for await (const event of stream) {
            switch (event.type) {
                case 'snapshot':
                    // After every (re)connect: replace what you hold with this.
                    console.log(
                        `${event.stream}: ${event.data.length} items, replace what you hold`,
                    )
                    break
                case 'order':
                    console.log('order', event.order.id, event.order.status)
                    break
                case 'position':
                    console.log(
                        'position',
                        event.position.symbol,
                        event.position.quantity,
                        event.position.closed ? 'closed' : 'open',
                    ) // decimals are strings
                    break
                case 'stream.gap':
                    // You read too slowly and events were dropped: read the state again.
                    console.warn(
                        `${event.endpoint}: ${event.dropped} events dropped`,
                    )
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
