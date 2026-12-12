import type { ChatMessage } from "prismarine-chat";

import type { Bot } from "mineflayer";
import { goals } from "mineflayer-pathfinder";
import { loadConfig } from "../src/core/config";
import recraft from "../utils/recraft";
import { verifyUserPermmited } from "../utils/verify-user";

const config = loadConfig();

/**
 * Mensagens do SERVIDOR (login/registro/party). Ignora chat de jogadores:
 * um jogador não pode forçar /login, /register ou /party aceitar.
 */
const onMessage = async (
	jsonMsg: ChatMessage,
	bot: Bot,
	position = "system",
): Promise<void> => {
	if (position === "chat") return;

	const message = jsonMsg.toString();
	const password = config.accountPassword;

	if (
		password &&
		(message.includes("/register") || message.includes("/registrar"))
	) {
		bot.chat(`/register ${password} ${password}`);
		bot.chat("/play fps");
	}
	if (password && (message.includes("/login") || message.includes("/logar"))) {
		bot.chat(`/login ${password}`);
		bot.chat("/play fps");
	}

	if (message.includes("convidou você para uma party")) {
		const user = jsonMsg.extra?.[2]?.toString().trim();
		if (user) bot.chat(`/party aceitar ${user}`);
	}
};

/**
 * Comandos de chat do líder. Use com `bot.on("chat", (username, message) =>
 * onChat(username, message, bot))` — a autorização é pelo username EXATO.
 */
export const onChat = async (
	username: string,
	message: string,
	bot: Bot,
): Promise<void> => {
	if (!verifyUserPermmited(username)) return;

	if (message.includes("recraft")) {
		await recraft(bot);
	}

	if (message.includes("frente")) {
		bot.setControlState("forward", true);
		setTimeout(() => {
			bot.setControlState("forward", false);
		}, 5000);
	}

	if (message.includes("slot 2")) {
		bot.setQuickBarSlot(3);
	}

	if (message.includes("atacar")) {
		const playerName = message.split("atacar")[1]?.trim() ?? "";
		const player = bot.players[playerName];
		if (!player?.entity) return;

		bot.setQuickBarSlot(0);
		bot.swordpvp.options.followConfig.mode = "jump";
		bot.swordpvp.attack(player.entity);
	}

	if (message.includes("stop")) {
		bot.swordpvp.stop();
	}

	if (message.includes("escuta")) {
		const myGoal = new goals.GoalNear(13, 74, 4, 1);
		await bot.pathfinder.goto(myGoal);
		bot.setControlState("jump", true);
	}

	if (message.includes("spawn")) {
		const myGoal = new goals.GoalNear(9, 73, 2, 1);
		await bot.pathfinder.goto(myGoal);
		await bot.look(0, 0);
	}

	if (message.includes("lobby")) {
		bot.chat("/lobby");
	}

	if (message.includes("sp")) {
		bot.chat("/spawn");
	}

	if (message.includes("c4")) {
		bot.chat("c4");
	}

	if (message.includes("say")) {
		bot.chat(message.split("say")[1]?.trim() ?? "");
	}
};

export default onMessage;
