import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import recraft from "./recraft";

/**
 * Reabastece a hotbar com sopas sem mexer nas que já estão nela.
 *
 * O slot 0 fica reservado para a arma; as sopas ocupam os slots 1–8. Sopas
 * fora da hotbar são movidas apenas para slots livres, em vez de sobrescrever
 * outra sopa (bug antigo: `quickBarStart + id + 1` para todas).
 */
const refil = async (bot: Bot) => {
	try {
		const slots = bot.inventory.slots.filter(
			(slot): slot is Item =>
				slot !== null && slot.name === "mushroom_stew" && slot.count > 0,
		);

		if (slots.length === 0) {
			console.log("não tinha sopa");
			await recraft(bot);
			return;
		}

		const quickBarStart =
			(bot as Bot & { QUICK_BAR_START?: number }).QUICK_BAR_START ??
			bot.inventory.hotbarStart;

		const targetSlots: number[] = [];
		for (let index = 1; index <= 8; index += 1) {
			targetSlots.push(quickBarStart + index);
		}

		const inHotbar = new Set(
			slots
				.filter(
					(slot) =>
						slot.slot >= quickBarStart && slot.slot <= quickBarStart + 8,
				)
				.map((slot) => slot.slot),
		);
		const freeTargets = targetSlots.filter((slot) => !inHotbar.has(slot));
		const movable = slots.filter((slot) => !inHotbar.has(slot.slot));

		for (const slot of movable) {
			const destination = freeTargets.shift();
			if (destination === undefined) break;
			await bot.moveSlotItem(slot.slot, destination);
			inHotbar.add(destination);
		}
	} catch (error) {
		console.log("error refil", error);
	}
};

export default refil;
