/**
 * `bun test` (sem argumento) casa apenas `*.test.ts`/`*.spec.ts`. A suíte E2E
 * vive em `harness.ts` para também rodar direto:
 *
 *   bun test test/e2e/harness.ts
 *
 * Este arquivo só importa a suíte para que o `bun test` global a registre.
 */
import "./harness.ts";
