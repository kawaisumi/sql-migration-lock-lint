import { parentPort } from 'node:worker_threads';
import { lint } from '../engine.js';
import { initialize } from '../parser/index.js';
import { lintFiles } from '../run.js';
import { validatePlaceholders } from '../placeholders.js';
import { resolveVersion } from '../version.js';
import type { LintRequest, WorkerReply } from './host.js';

const port = parentPort!;
const reply = (message: WorkerReply): void => port.postMessage(message);

await initialize();
// Runs every code path a few times, so the first real call is already fast.
const WARM_UP = {
  mysql:
    "ALTER TABLE a ADD COLUMN b INT AFTER c, DROP COLUMN d, MODIFY e BIGINT; CREATE TABLE t (id INT); DELETE FROM a; SELECT * FROM a WHERE DATE(b) = '1' AND c LIKE '%x' LIMIT 1;",
  postgres:
    "CREATE INDEX i ON a (b); ALTER TABLE a ALTER b SET NOT NULL, ALTER c TYPE bigint; DELETE FROM a; SELECT * FROM a WHERE lower(b) = $1 AND c LIKE '%x' LIMIT 1;",
} as const;
for (let i = 0; i < 5; i++) {
  lint(WARM_UP.mysql, { dialect: 'mysql' });
  lint(WARM_UP.postgres, { dialect: 'postgres' });
}

port.on('message', ({ id, files, options }: LintRequest & { id: number }) => {
  try {
    // Validated on their own, because these messages never quote the SQL.
    resolveVersion(options.dialect, options.version);
    validatePlaceholders(options.placeholders);
  } catch (e) {
    return reply({ id, error: (e as Error).message });
  }
  try {
    reply({ id, results: lintFiles(files, options, (done) => reply({ id, done })) });
  } catch {
    reply({ id, error: 'The analyzer failed. The SQL was not checked.' });
  }
});
// Work left over from loading the parsers can block the first turn of the event
// loop for 200 ms, so report ready only once a message would really be served.
setTimeout(() => reply({ ready: true }), 0);
