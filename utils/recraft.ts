import type { Bot } from "mineflayer";
import craftItem from "./craft-item";

const recraft = async (bot: Bot) => {
	await craftItem(bot, "mushroom_stew", 1);
};

export default recraft;
