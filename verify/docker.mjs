import { spawnSync } from 'node:child_process';

// Set DOCKER="sudo docker" where the daemon needs root.
const [command, ...prefix] = (process.env.DOCKER ?? 'docker').split(' ');

export function docker(args, input) {
  return spawnSync(command, [...prefix, ...args], { input, encoding: 'utf8', maxBuffer: 1e9 });
}

/** Runs fn with a throwaway container and always removes it. */
export async function withContainer(image, options, serverArgs, ready, fn) {
  const name = `lock-lint-verify-${image.replace(/\W/g, '-')}-${process.pid}`;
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
