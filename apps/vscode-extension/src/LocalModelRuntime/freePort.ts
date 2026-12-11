import * as net from 'node:net';

/** How long to wait for something to answer before deciding the port is free. */
const CONNECT_TIMEOUT_MS = 400;
/** How many ports above the preferred one are tried. */
const MAX_PORT_STEPS = 20;

/** True when some program is already listening on `port` on this computer. */
export function portIsBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const settle = (busy: boolean) => { socket.destroy(); resolve(busy); };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => settle(false));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/**
 * The preferred port when it is free, else the next free one above it.
 *
 * This matters because a second model server started on a busy port does not
 * replace the first: the first keeps answering, and every request would go to
 * the wrong model while the UI names the new one.
 */
export async function firstFreePort(preferred: number): Promise<number> {
  for (let port = preferred; port < preferred + MAX_PORT_STEPS; port++) {
    if (!(await portIsBusy(port))) return port;
  }
  throw new Error(`Ports ${preferred} to ${preferred + MAX_PORT_STEPS - 1} are all in use. Stop another model server or change vectra.llamaCppPort.`);
}
