import { describe, expect, test } from "bun:test";
import type { Bot } from "mineflayer";
import refil from "../../utils/refil.ts";

interface SlotItem {
	slot: number;
	name: string;
	count: number;
	type?: number;
}

class FakeInventoryBot {
	readonly moves: Array<[number, number]> = [];
	readonly inventory: { hotbarStart: number; slots: Array<SlotItem | null> };

	constructor(slots: SlotItem[]) {
		this.inventory = { hotbarStart: 36, slots };
	}

	async moveSlotItem(source: number, destination: number): Promise<void> {
		this.moves.push([source, destination]);
	}

	async craft(): Promise<void> {
		throw new Error("recraft não esperado");
	}
}

function asBot(bot: FakeInventoryBot): Bot {
	return bot as unknown as Bot;
}

function stew(slot: number): SlotItem {
	return { slot, name: "mushroom_stew", count: 1, type: 282 };
}

describe("refil", () => {
	test("não move sopas que já estão na hotbar", async () => {
		const bot = new FakeInventoryBot([
			{ slot: 0, name: "iron_sword", count: 1 },
			stew(36),
			stew(37),
			stew(38),
			stew(9),
			stew(10),
		]);

		await refil(asBot(bot));

		expect(bot.moves).toEqual([
			[9, 39],
			[10, 40],
		]);
	});

	test("usa o primeiro slot livre e respeita o slot 0 da arma", async () => {
		const bot = new FakeInventoryBot([
			{ slot: 0, name: "iron_sword", count: 1 },
			stew(12),
			stew(13),
		]);

		await refil(asBot(bot));

		expect(bot.moves).toEqual([
			[12, 37],
			[13, 38],
		]);
	});

	test("não move nada quando a hotbar já está cheia de sopas", async () => {
		const slots: SlotItem[] = [{ slot: 0, name: "iron_sword", count: 1 }];
		for (let index = 1; index <= 8; index += 1) slots.push(stew(36 + index));
		slots.push(stew(20));
		const bot = new FakeInventoryBot(slots);

		await refil(asBot(bot));

		expect(bot.moves).toHaveLength(0);
	});
});
