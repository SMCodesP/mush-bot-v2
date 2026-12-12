import { describe, expect, test } from "bun:test";
import { shardProxies, type ProxyEndpoint } from "../../src/core/proxy-file.ts";

function makeProxies(count: number): ProxyEndpoint[] {
	return Array.from({ length: count }, (_, i) => ({
		raw: `10.0.0.${i + 1}:1080`,
		host: `10.0.0.${i + 1}`,
		port: 1080,
	}));
}

describe("shardProxies", () => {
	test("shards são disjuntos e cobrem 100% da lista original sem duplicatas", () => {
		const proxies = makeProxies(17);

		for (const shardCount of [2, 3, 4, 5]) {
			const shards = Array.from({ length: shardCount }, (_, idx) =>
				shardProxies(proxies, idx, shardCount),
			);

			// Disjuntos: nenhum proxy aparece em mais de um shard
			const seen = new Set<string>();
			for (const shard of shards) {
				for (const proxy of shard) {
					expect(seen.has(proxy.raw)).toBe(false);
					seen.add(proxy.raw);
				}
			}

			// Cobertura total: todos os proxies da lista original estão presentes
			expect(seen.size).toBe(proxies.length);
			for (const proxy of proxies) {
				expect(seen.has(proxy.raw)).toBe(true);
			}
		}
	});

	test("shardCount <= 1 retorna cópia completa da lista", () => {
		const proxies = makeProxies(4);
		expect(shardProxies(proxies, 0, 1).map((p) => p.raw)).toEqual(proxies.map((p) => p.raw));
		expect(shardProxies(proxies, 2, 0).map((p) => p.raw)).toEqual(proxies.map((p) => p.raw));
	});

	test("lida com shardCount > proxies.length e índices negativos/fora do range", () => {
		const proxies = makeProxies(2);
		const shards = Array.from({ length: 4 }, (_, idx) => shardProxies(proxies, idx, 4));
		expect(shards.map((s) => s.length)).toEqual([1, 1, 0, 0]);
		expect(shards.flat().map((p) => p.raw)).toEqual(["10.0.0.1:1080", "10.0.0.2:1080"]);

		// Índice negativo faz wrap determinístico
		expect(shardProxies(proxies, -1, 2).map((p) => p.raw)).toEqual(
			shardProxies(proxies, 1, 2).map((p) => p.raw),
		);
	});
});
