import { createClient } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN. The API is https://api.traderspost.io, which is production: pass baseUrl to point elsewhere.
const client = createClient()

async function main(): Promise<void> {
    for await (const strategy of client.strategies.listAll({ owned: true })) {
        console.log(strategy.id, strategy.name)
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
