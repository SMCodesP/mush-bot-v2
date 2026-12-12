import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";

const dropBowl = async (bot: Bot) => {
	try {
		const slots = bot.inventory.slots.filter(
			(slot): slot is Item => slot !== null && slot.type === 281 && slot.count < 9,
		);
		for (const slot of slots) {
			await bot.tossStack(slot);
		}
	} catch (error) {
		console.log("error dropBowl", error);
	}
};

export default dropBowl;
