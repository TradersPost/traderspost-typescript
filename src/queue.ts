/**
 * A first-in first-out queue whose `shift()` costs the same however long it is: `Array.prototype.shift` moves every item that is left, which
 * made draining a long queue quadratic. Items are taken from a moving head, and the array is cut back once the head has passed half of it.
 *
 * @internal
 */
export class Queue<T> {
    private items: T[] = []
    private head = 0

    get length(): number {
        return this.items.length - this.head
    }

    push(item: T): void {
        this.items.push(item)
    }

    shift(): T | undefined {
        if (this.head >= this.items.length) {
            return undefined
        }

        const item = this.items[this.head]

        // Let go of the item now: the slot stays in the array until the next cut.
        this.items[this.head] = undefined as T
        this.head++

        if (this.head === this.items.length) {
            this.clear()
        } else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head)
            this.head = 0
        }

        return item
    }

    /** Takes out every item `predicate` says yes to, in one pass, and returns them; the others keep their order. */
    removeWhere(predicate: (item: T) => boolean): T[] {
        const removed: T[] = []
        const kept: T[] = []

        for (let index = this.head; index < this.items.length; index++) {
            const item = this.items[index]!

            ;(predicate(item) ? removed : kept).push(item)
        }

        this.items = kept
        this.head = 0

        return removed
    }

    clear(): void {
        this.items = []
        this.head = 0
    }
}
