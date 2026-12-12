import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { Window } from "prismarine-windows";
import { sleep } from "../src/core/backoff";
import { heads } from "../utils/heads";

const titles = ["Clique no bloco Vermelho", "Clique no bloco Amarelo", "Clique no bloco Verde"];
const characterPages = new Set([
	"Biblioteca: Personagens (1/5)",
	"Biblioteca: Personagens (2/5)",
	"Biblioteca: Personagens (3/5)",
]);

interface SkullNbtValue {
	SkullOwner?: {
		value?: {
			Properties?: {
				value?: {
					textures?: {
						value?: {
							value?: Array<{
								Value?: {
									value?: string;
								};
							}>;
						};
					};
				};
			};
		};
	};
}

type WithdrawableWindow = Window<unknown> & {
	withdraw: (
		itemType: number,
		metadata: number | null,
		count: number | null,
		nbt?: Item["nbt"],
	) => Promise<void>;
};

const getSkullTexture = (nbt: Item["nbt"] | undefined): string | undefined => {
	if (!nbt || typeof nbt.value !== "object" || nbt.value === null || Array.isArray(nbt.value)) {
		return undefined;
	}
	const root = nbt.value as SkullNbtValue;
	return root.SkullOwner?.value?.Properties?.value?.textures?.value?.value?.[0]?.Value?.value;
};

const hasWithdraw = (window: Window<unknown>): window is WithdrawableWindow => {
	return "withdraw" in window && typeof (window as Partial<WithdrawableWindow>).withdraw === "function";
};

const byPassAntiBot = async (
	window: Window<unknown>,
	bot: Bot,
	loginCommand?: string,
) => {
	let title: { text?: string };
	try {
		title = JSON.parse(window.title) as { text?: string };
	} catch {
		// Título não-JSON: não é uma janela do anti-bot.
		return;
	}
	if (typeof title.text !== "string") return;

	if (titles.includes(title.text)) {
		const slot = window.slots.find((slot) => {
			const texture = getSkullTexture(slot?.nbt);
			return texture !== undefined && heads.includes(texture);
		});

		if (!slot) return;

		if (hasWithdraw(window)) {
			await window.withdraw(slot.type, slot.metadata, slot.count, slot.nbt);
		}
		await sleep(1000);
		if (loginCommand) bot.chat(loginCommand);
	}

	if (title.text === "Sua skin") {
		setTimeout(() => {
			bot.clickWindow(32, 0, 0);
		}, 1000);
	}
	if (title.text === "Biblioteca de skins") {
		setTimeout(() => {
			bot.clickWindow(11, 0, 0);
		}, 1000);
	}
	if (characterPages.has(title.text)) {
		setTimeout(() => {
			bot.clickWindow(41, 0, 0);
		}, 1000);
	}
	if (title.text === "Biblioteca: Personagens (4/5)") {
		setTimeout(() => {
			bot.clickWindow(32, 0, 0);
			setTimeout(() => {
				bot.closeWindow(window)
			}, 1000);
		}, 1000);
	}
};

export default byPassAntiBot;
