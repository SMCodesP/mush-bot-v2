import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Bot } from "mineflayer";
import type { ChatMessage } from "prismarine-chat";
import { verifyUserPermmited } from "../../utils/verify-user.ts";

// Mock pathfinder and recraft so events/message.ts loads without real mineflayer
mock.module("mineflayer-pathfinder", () => ({
	pathfinder: () => {},
	Movements: class {},
	goals: {
		GoalFollow: class {},
		GoalNear: class {
			constructor(
				public x: number,
				public y: number,
				public z: number,
				public range: number,
			) {}
		},
	},
}));

mock.module("../../utils/recraft", () => ({
	default: async () => {},
}));

let savedPassword: string | undefined;

function fakeChatMessage(text: string, extra?: Array<{ toString(): string }>): ChatMessage {
	return {
		toString: () => text,
		extra: extra as ChatMessage["extra"],
	} as unknown as ChatMessage;
}

function fakeBot(): Bot & {
	chat: ReturnType<typeof mock>;
	setQuickBarSlot: ReturnType<typeof mock>;
	setControlState: ReturnType<typeof mock>;
	swordpvp: { stop: ReturnType<typeof mock>; attack: ReturnType<typeof mock>; options: { followConfig: { mode: string } } };
} {
	return {
		chat: mock(() => {}),
		setQuickBarSlot: mock(() => {}),
		setControlState: mock(() => {}),
		players: {},
		swordpvp: {
			stop: mock(() => {}),
			attack: mock(() => {}),
			options: { followConfig: { mode: "standard" } },
		},
	} as unknown as Bot & {
		chat: ReturnType<typeof mock>;
		setQuickBarSlot: ReturnType<typeof mock>;
		setControlState: ReturnType<typeof mock>;
		swordpvp: { stop: ReturnType<typeof mock>; attack: ReturnType<typeof mock>; options: { followConfig: { mode: string } } };
	};
}

describe("chat auth (events/message.ts & verify-user.ts)", () => {
	beforeEach(() => {
		savedPassword = process.env["MC_ACCOUNT_PASSWORD"];
		process.env["MC_ACCOUNT_PASSWORD"] = "s3cretPass";
	});

	afterEach(() => {
		if (savedPassword === undefined) delete process.env["MC_ACCOUNT_PASSWORD"];
		else process.env["MC_ACCOUNT_PASSWORD"] = savedPassword;
	});

	test("position 'chat' não dispara /login, /register nem /party aceitar", async () => {
		const { default: onMessage } = await import("../../events/message.ts");
		const bot = fakeBot();

		await onMessage(fakeChatMessage("Use /login <senha> para entrar"), bot, "chat");
		await onMessage(fakeChatMessage("Use /register <senha> para registrar"), bot, "chat");
		await onMessage(
			fakeChatMessage("JogadorX convidou você para uma party", [
				{ toString: () => "" },
				{ toString: () => "" },
				{ toString: () => "JogadorX" },
			]),
			bot,
			"chat",
		);

		expect(bot.chat).not.toHaveBeenCalled();
	});

	test("position 'system' dispara /login, /register e /party aceitar", async () => {
		const { default: onMessage } = await import("../../events/message.ts");
		const bot = fakeBot();

		await onMessage(fakeChatMessage("Use /login <senha> para entrar"), bot, "system");
		await onMessage(fakeChatMessage("Use /registrar <senha>"), bot, "system");
		await onMessage(
			fakeChatMessage("Leader1 convidou você para uma party", [
				{ toString: () => "" },
				{ toString: () => "" },
				{ toString: () => "Leader1" },
			]),
			bot,
			"system",
		);

		const chats = bot.chat.mock.calls.map((c) => c[0]);
		expect(chats).toContain("/login s3cretPass");
		expect(chats).toContain("/register s3cretPass s3cretPass");
		expect(chats).toContain("/party aceitar Leader1");
	});

	test("verifyUserPermmited e onChat exigem username exato do líder", async () => {
		expect(verifyUserPermmited("wFjox")).toBe(true);
		expect(verifyUserPermmited("OdeioDemonios")).toBe(true);
		expect(verifyUserPermmited("FL0RASTEY_")).toBe(true);

		// Substrings, prefixos, sufixos, case diferente e vazio devem falhar
		expect(verifyUserPermmited("wFjox2")).toBe(false);
		expect(verifyUserPermmited("x_wFjox")).toBe(false);
		expect(verifyUserPermmited("wfjox")).toBe(false);
		expect(verifyUserPermmited("wFjox ")).toBe(false);
		expect(verifyUserPermmited("")).toBe(false);

		const { onChat } = await import("../../events/message.ts");
		const bot = fakeBot();

		await onChat("FakewFjox", "lobby stop", bot);
		expect(bot.chat).not.toHaveBeenCalled();
		expect(bot.swordpvp.stop).not.toHaveBeenCalled();

		await onChat("wFjox", "lobby", bot);
		expect(bot.chat).toHaveBeenCalledWith("/lobby");
	});
});
