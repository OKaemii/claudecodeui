import http, { type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http';
import { BlockList, isIPv4, type Socket } from 'node:net';
import os from 'node:os';

import type { NextFunction, Request, Response } from 'express';

/**
 * Who may talk to this server. Whoever signs in gets a shell on this machine, so:
 *
 * - only pages this server sent may call it: `Host` has to be a name it is known by, and `Origin` has to match;
 * - the first account can be made on this machine only;
 * - five wrong passwords from one address close the login for that address for a quarter of an hour;
 * - ALSO_LISTEN adds private addresses (ZeroTier) beside HOST, and only that network's own machines get in there.
 *
 * Nothing here trusts X-Forwarded-For. A proxy on this machine would make every visitor look local, so do not add one.
 */

const TRIES = 5;
const WAIT_MS = 15 * 60_000;
const RETRY_MS = 15_000;
const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const words = (value: string | undefined) => (value ?? '').split(',').map((word) => word.trim()).filter(Boolean);

/** ALSO_LISTEN as a list. A wildcard would open every network, so it is refused. */
export function readExtraAddresses(value = process.env.ALSO_LISTEN): string[] {
  const addresses = words(value);
  const wrong = addresses.find((address) => !isIPv4(address) || address === '0.0.0.0');
  if (wrong) {
    throw new Error(`ALSO_LISTEN takes single IPv4 addresses, not ${wrong}`);
  }
  return addresses;
}

export function createDoor(names: string[] = [], now: () => number = Date.now) {
  const known = new Set(['127.0.0.1', 'localhost', '[::1]', ...names.map((name) => name.toLowerCase())]);
  const tries = new Map<string, { count: number; until: number }>();

  /** Whether a request comes from a page this server sent, or from a program that sends no `Origin`. */
  const isOwnRequest = (headers: IncomingHttpHeaders): boolean => {
    try {
      const own = new URL(`http://${headers.host}`);
      if (!headers.host || !known.has(own.hostname)) {
        return false;
      }
      return headers.origin === undefined || new URL(headers.origin).host === own.host;
    } catch {
      return false;
    }
  };

  const refuse = (res: Response, status: number, code: string, message: string) => {
    res.status(status).json({ success: false, error: { code, message } });
  };

  return {
    isOwnRequest,

    ownRequestsOnly(req: Request, res: Response, next: NextFunction) {
      if (isOwnRequest(req.headers)) {
        return next();
      }
      refuse(res, 403, 'FOREIGN_REQUEST', 'This address or page is not one the server knows.');
    },

    thisMachineOnly(req: Request, res: Response, next: NextFunction) {
      if (LOCAL.has(req.socket.remoteAddress ?? '')) {
        return next();
      }
      refuse(res, 403, 'SETUP_IS_LOCAL', 'Make the account on the computer itself first, then sign in here.');
    },

    /** Counts a try before the password is compared, so tries sent all at once are counted too. */
    limitTries(req: Request, res: Response, next: NextFunction) {
      const time = now();
      for (const [address, entry] of tries) {
        if (entry.until <= time) tries.delete(address);
      }
      const address = req.socket.remoteAddress ?? '';
      const entry = tries.get(address) ?? { count: 0, until: time + WAIT_MS };
      if (entry.count >= TRIES) {
        res.setHeader('Retry-After', Math.ceil((entry.until - time) / 1000));
        return refuse(res, 429, 'TOO_MANY_TRIES', 'Too many wrong passwords. Try again in a quarter of an hour.');
      }
      tries.set(address, { count: entry.count + 1, until: time + WAIT_MS });
      res.on('finish', () => {
        if (res.statusCode === 200) tries.delete(address);
      });
      next();
    },
  };
}

/**
 * Whether a connection to one of this machine's addresses came over that address's own network.
 * macOS also answers a packet for it that arrives over another network, the Wi-Fi for one.
 */
export function cameOverItsOwnNetwork(local: string, remote: string, interfaces = os.networkInterfaces()): boolean {
  const plain = (address: string) => address.replace(/^::ffff:/, '');
  const card = Object.values(interfaces).flat().find((entry) => entry?.address === plain(local));
  if (!card?.cidr || !isIPv4(plain(remote))) {
    return false;
  }
  const network = new BlockList();
  network.addSubnet(card.address, Number(card.cidr.split('/')[1]), 'ipv4');
  return network.check(plain(remote), 'ipv4');
}

/** Serves the same app on more addresses. One that is not there yet (ZeroTier starts later) is tried again. */
export function listenAlso(main: Server, app: RequestListener, addresses: string[], port: number): Server[] {
  return addresses.map((address) => {
    const extra = http.createServer(app);
    const listen = () => extra.listen(port, address);
    extra.on('connection', (socket: Socket) => {
      if (!cameOverItsOwnNetwork(socket.localAddress ?? '', socket.remoteAddress ?? '')) socket.destroy();
    });
    extra.on('upgrade', (request, socket, head) => main.emit('upgrade', request, socket, head));
    extra.on('listening', () => console.log(`[INFO] Also listening on http://${address}:${port}`));
    extra.on('error', (error: NodeJS.ErrnoException) => {
      console.warn(`[WARN] Not listening on ${address} yet: ${error.code ?? error.message}`);
      setTimeout(listen, RETRY_MS).unref();
    });
    listen();
    return extra;
  });
}
