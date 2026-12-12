/**
 * Leitura de proxies SOCKS5 e atribuição sticky (1 IP por bot).
 *
 * Regras:
 * - o mesmo proxy nunca é entregue a dois nicks ao mesmo tempo;
 * - a escolha é determinística por nick (sticky entre reconexões);
 * - proxy marcado como ruim entra em cooldown e o bot recebe outro;
 * - o arquivo original não é reescrito em runtime (evita corrida entre workers).
 */

import { hashString } from "./backoff";

export interface ProxyEndpoint {
	raw: string;
	host: string;
	port: number;
	username?: string;
	password?: string;
}

export function parseProxyLine(line: string): ProxyEndpoint | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith("#")) return null;

	// socks5://user:pass@host:port
	if (trimmed.includes("://")) {
		try {
			const url = new URL(trimmed);
			const port = Number.parseInt(url.port, 10);
			if (!url.hostname || !Number.isFinite(port)) return null;
			return {
				raw: trimmed,
				host: url.hostname,
				port,
				username: decodeURIComponent(url.username) || undefined,
				password: decodeURIComponent(url.password) || undefined,
			};
		} catch {
			return null;
		}
	}

	// host:port:user:pass | host:port
	const parts = trimmed.split(":");
	if (parts.length < 2) return null;
	const host = parts[0]?.trim();
	const port = Number.parseInt(parts[1]?.trim() ?? "", 10);
	if (!host || !Number.isFinite(port) || port <= 0) return null;

	return {
		raw: trimmed,
		host,
		port,
		username: parts[2]?.trim() || undefined,
		password: parts.slice(3).join(":").trim() || undefined,
	};
}

export async function loadProxies(path: string): Promise<ProxyEndpoint[]> {
	const file = Bun.file(path);
	if (!(await file.exists())) return [];
	const text = await file.text();
	const seen = new Set<string>();
	const proxies: ProxyEndpoint[] = [];

	for (const line of text.split(/\r?\n/)) {
		const proxy = parseProxyLine(line);
		if (!proxy || seen.has(proxy.raw)) continue;
		seen.add(proxy.raw);
		proxies.push(proxy);
	}

	return proxies;
}

/**
 * Divide a lista em shards disjuntos para workers distintos. Cada worker só
 * enxerga o seu shard, então dois processos nunca atribuem o mesmo IP a bots
 * diferentes (o assigner em memória é por processo).
 */
export function shardProxies(
	proxies: readonly ProxyEndpoint[],
	shardIndex: number,
	shardCount: number,
): ProxyEndpoint[] {
	if (shardCount <= 1) return [...proxies];
	const count = Math.max(1, Math.trunc(shardCount));
	const index = ((Math.trunc(shardIndex) % count) + count) % count;
	return proxies.filter((_, position) => position % count === index);
}

export class StickyProxyAssigner {
	private readonly byNick = new Map<string, string>();
	private readonly used = new Set<string>();
	private readonly cooldownUntil = new Map<string, number>();

	assign(
		nick: string,
		proxies: readonly ProxyEndpoint[],
		now: number = Date.now(),
	): ProxyEndpoint | null {
		if (proxies.length === 0) return null;

		const currentRaw = this.byNick.get(nick);
		if (currentRaw) {
			const current = proxies.find((proxy) => proxy.raw === currentRaw);
			if (current && this.isAvailable(current.raw, now, nick)) return current;
			this.release(nick);
		}

		const start = hashString(nick) % proxies.length;
		for (let offset = 0; offset < proxies.length; offset++) {
			const candidate = proxies[(start + offset) % proxies.length];
			if (!candidate || !this.isAvailable(candidate.raw, now, nick)) continue;
			this.byNick.set(nick, candidate.raw);
			this.used.add(candidate.raw);
			return candidate;
		}

		return null;
	}

	/** Marca o proxy como ruim e libera o nick para receber outro. */
	markBad(proxy: ProxyEndpoint, cooldownMs: number, now: number = Date.now()): void {
		const until = now + Math.max(1000, cooldownMs);
		this.cooldownUntil.set(proxy.raw, until);
		for (const [nick, raw] of this.byNick) {
			if (raw === proxy.raw) this.byNick.delete(nick);
		}
		this.used.delete(proxy.raw);
	}

	release(nick: string): void {
		const raw = this.byNick.get(nick);
		if (!raw) return;
		this.byNick.delete(nick);
		this.used.delete(raw);
	}

	assignmentOf(nick: string): string | undefined {
		return this.byNick.get(nick);
	}

	isCoolingDown(raw: string, now: number = Date.now()): boolean {
		const until = this.cooldownUntil.get(raw);
		if (until === undefined) return false;
		if (until <= now) {
			this.cooldownUntil.delete(raw);
			return false;
		}
		return true;
	}

	private isAvailable(raw: string, now: number, nick: string): boolean {
		if (this.isCoolingDown(raw, now)) return false;
		// `used` é o índice raw -> "em uso"; só o dono atual pode reutilizar.
		return !this.used.has(raw) || this.byNick.get(nick) === raw;
	}
}
