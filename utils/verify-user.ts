const permitted = new Set(["wFjox", "OdeioDemonios", "FL0RASTEY_"]);

/**
 * Autorização por remetente EXATO (não por substring da mensagem).
 * Usar apenas com o username do evento `chat` do mineflayer.
 */
export const verifyUserPermmited = (username: string): boolean => {
	return permitted.has(username);
};
