import { DurableObject } from 'cloudflare:workers';

/** Maximum number of pre-sign-in KV writes per Worker in a UTC day. */
const DAILY_WRITE_LIMIT = 100;

/** Length of a UTC day in milliseconds. */
const UTC_DAY_MS = 86_400_000;

/** Persist the current daily count across Durable Object restarts. */
interface DailyCount {
	/** UTC day number that owns this count. */
	day: number;
	/** Reservations made during that UTC day. */
	writes: number;
}

/** Serialize reservations for a Worker's pre-sign-in KV writes. */
export class OAuthWriteBudget extends DurableObject {
	/** Reserve one write or return seconds until the budget resets. */
	async reserve(): Promise<number> {
		return this.ctx.storage.transactionSync(() => {
			const now = Date.now();
			const day = Math.floor(now / UTC_DAY_MS);
			const count = this.ctx.storage.kv.get<DailyCount>('count');
			const writes = count?.day === day ? count.writes : 0;

			if (writes >= DAILY_WRITE_LIMIT) {
				return Math.ceil(((day + 1) * UTC_DAY_MS - now) / 1000);
			}

			this.ctx.storage.kv.put('count', { day, writes: writes + 1 });
			return 0;
		});
	}
}

/** Reserve one write against this Worker's shared OAuth budget. */
export function reserveOAuthWrite(budget: DurableObjectNamespace<OAuthWriteBudget>): Promise<number> {
	return budget.getByName('oauth-writes').reserve();
}
