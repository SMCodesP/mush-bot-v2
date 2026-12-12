/**
 * Compatibilidade para o deploy (`deploy/entrypoint.sh` chama este arquivo no
 * modo worker/manager). A implementação real do supervisor está em `index.ts`.
 */
import "../../index.ts";
