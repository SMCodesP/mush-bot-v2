import type { Bot } from "mineflayer";

async function craftItem(bot: Bot, name: string, amount: number | string) {
	const newAmount = typeof amount === "number" ? amount : Number.parseInt(amount, 10);
	const item = bot.registry.itemsByName[name];

	if (item) {
		const recipe = bot.recipesFor(item.id, null, 1, null)[0];
		if (recipe) {
			try {
				await bot.craft(recipe, newAmount, undefined);
			} catch (err) {}
		}
	}
}

export default craftItem;
