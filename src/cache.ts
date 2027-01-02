/** A fixed number of recent results. Only the owner sees the stored values. */
export class BoundedCache<T> {
	private readonly entries = new Map<string, T>();

	constructor(private readonly limit: number) {}

	get(key: string): T | undefined {
		const value = this.entries.get(key);
		if (value !== undefined) {
			this.entries.delete(key);
			this.entries.set(key, value);
		}
		return value;
	}

	set(key: string, value: T): void {
		this.entries.delete(key);
		if (this.entries.size >= this.limit) {
			// A fresh iterator may scan all the previously deleted slots.
			// Drop a batch of old entries in one pass on long proof streams.
			const keep = this.limit - Math.max(1, Math.floor(this.limit / 8));
			for (const oldest of this.entries.keys()) {
				this.entries.delete(oldest);
				if (this.entries.size <= keep) break;
			}
		}
		this.entries.set(key, value);
	}
}
