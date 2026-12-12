import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import dropBowl from "../utils/dropBowl";
import refil from "../utils/refil";

let refilling = false;

const onDamage = async (bot: Bot) => {
	const health = bot.health;
	if (health < 16.5) {
		if (refilling) return;
		const slot = bot.inventory.slots
			.filter((slot): slot is Item => slot !== null && slot.slot > 36)
			.find((slot) => slot.name === "mushroom_stew");

		if (slot) {
			console.log(slot.slot - 36);
			bot.setQuickBarSlot(slot.slot - 36);
			bot.activateItem();
			setTimeout(async () => {
				await dropBowl(bot);
				setTimeout(() => {
					bot.setQuickBarSlot(0);
				}, 200);
			}, 400);
			console.log("tomei sopa e troquei para espada");
		} else {
			console.log("não tinha sopa");
			refilling = true;
			await refil(bot);
			refilling = false;
		}
	}
};

export default onDamage;
