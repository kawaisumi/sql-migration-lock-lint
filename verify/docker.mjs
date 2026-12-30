import { spawnSync } from 'node:child_process';

// Set DOCKER="sudo docker" where the daemon needs root.
export const dockerCommand = (process.env.DOCKER ?? 'docker').split(' ');
const [command, ...prefix] = dockerCommand;

export function docker(args, input, timeout) {
  return spawnSync(command, [...prefix, ...args], { input, encoding: 'utf8', maxBuffer: 1e9, timeout });
}

/** Data in memory and no flushing: the servers are thrown away anyway. */
export const MYSQL = {
  options: ['--tmpfs', '/var/lib/mysql:size=1g', '-e', 'MYSQL_ALLOW_EMPTY_PASSWORD=1', '-e', 'MYSQL_DATABASE=v'],
  server: ['--innodb-buffer-pool-size=64M', '--performance-schema=OFF', '--skip-log-bin', '--innodb-flush-log-at-trx-commit=0'],
  ready: (name) => docker(['exec', name, 'mysql', '-uroot', '-h127.0.0.1', '-e', 'SELECT 1', 'v']).status === 0,
};
export const POSTGRES = {
  options: ['-e', 'POSTGRES_PASSWORD=verify'],
  server: ['-c', 'fsync=off'],
  ready: (name) => docker(['exec', name, 'psql', '-U', 'postgres', '-h127.0.0.1', '-c', 'SELECT 1']).status === 0,
};

let containers = 0;
/** Runs fn with a throwaway container and always removes it. */
export async function withContainer(image, options, serverArgs, ready, fn) {
  const name = `lock-lint-verify-${image.replace(/\W/g, '-')}-${process.pid}-${containers++}`;
  const started = docker(['run', '-d', '--rm', '--name', name, ...options, image, ...serverArgs]);
  if (started.status !== 0) throw new Error(`Cannot start ${image}: ${started.stderr}`);
  try {
    for (let i = 0; ; i++) {
      if (ready(name)) break;
      if (i > 90) throw new Error(`${image} did not become ready`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    return await fn(name);
  } finally {
    docker(['rm', '-f', name]);
  }
}

/** A template with its placeholders filled in for the tables of the checks. */
export function fillTemplate(template, value) {
  return template.replaceAll('<value>', value).replaceAll('<primary key>', 'id').replaceAll('<first id>', '1').replaceAll('<last id>', '1000');
}

/** A server per version is too much for a small machine to start at once. */
export async function inBatches(items, fn, size = 4) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length > 0) await fn(queue.shift());
    }),
  );
}
