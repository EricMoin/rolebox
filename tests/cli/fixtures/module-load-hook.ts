/**
 * Preload module-resolution probe used by lazy-loading tests.
 *
 * Every resolved module URL is appended to `ROLEBOX_TEST_MODULE_LOG` (when
 * set). When `ROLEBOX_TEST_BLOCK_MODULE` names a substring of a resolved URL,
 * resolution throws for that module so a test can simulate one failing lazy
 * command loader without touching production files.
 */
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const logFile = process.env.ROLEBOX_TEST_MODULE_LOG;
const blockedFragment = process.env.ROLEBOX_TEST_BLOCK_MODULE;

if (logFile) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      appendFileSync(logFile, `${result.url}\n`, "utf8");
      if (blockedFragment && result.url.includes(blockedFragment)) {
        throw new Error(`blocked module load: ${blockedFragment}`);
      }
      return result;
    },
  });
}
