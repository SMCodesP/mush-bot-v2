import type { Bot } from "mineflayer";
import { Movements } from "mineflayer-pathfinder";

// const mineflayerViewer = require('prismarine-viewer').mineflayer


const spawn = async (bot: Bot) => {
	bot.chat("/play ctf");
	console.info(`Nasceu ${bot.username}`);

	const moves = new Movements(bot);
	moves.allowFreeMotion = true;
	moves.allowParkour = true;
	moves.allowSprinting = true;
	bot.pathfinder.setMovements(moves);
	bot.physics.yawSpeed = 50;

	// mineflayerViewer(bot, { port: 3000 })

	// const path = [bot.entity.position.clone()]
	// bot.on('move', () => {
	//   if (path[path.length - 1].distanceTo(bot.entity.position) > 1) {
	// 		path.push(bot.entity.position.clone());
	// 		bot.viewer.drawLine("path", path);
	// 	}
	// });
};

export default spawn;
