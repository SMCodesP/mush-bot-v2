/**
 * Backoff exponencial com jitter.
 *
 * Sem jitter, 50 bots derrubados ao mesmo tempo reconectam no mesmo instante e
 * transformam um kick isolado em rate-limit/ban em massa.
 */

export function backoffDelay(
	attempt: number,
	baseMs: number,
	maxMs: number,
	random: () => number = Math.random,
): number {
	const safeAttempt = Math.max(0, Math.floor(attempt));
	const exponential = Math.min(maxMs, baseMs * 2 ** safeAttempt);
	// 50% a 100% do valor: espalha a frota sem deixar o bot lento demais.
	const jitter = 0.5 + random() * 0.5;
	return Math.max(baseMs, Math.round(exponential * jitter));
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Hash determinístico simples (djb2), para sticky proxy por nick. */
export function hashString(value: string): number {
	let hash = 5381;
	for (let i = 0; i < value.length; i++) {
		hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
	}
	return hash >>> 0;
}
