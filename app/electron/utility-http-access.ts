import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export interface UtilityBinding {
  host: "127.0.0.1" | "0.0.0.0";
  port: number;
  lan: boolean;
}

export function utilityAddresses(lan: boolean): string[] {
  const addresses = new Set(["127.0.0.1"]);
  if (lan) for (const list of Object.values(networkInterfaces())) {
    for (const address of list ?? []) if (address.family === "IPv4") addresses.add(address.address);
  }
  return [...addresses];
}

export function utilityHostAllowed(req: IncomingMessage, binding: UtilityBinding): boolean {
  const host = req.headers.host?.match(/^([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/);
  if (!host || Number(host[2] ?? 80) !== binding.port) return false;
  const name = host[1].toLowerCase();
  return name === "localhost" || utilityAddresses(binding.lan).includes(name);
}

const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
loopbackAddresses.addAddress("::1", "ipv6");

export function utilityPeerIsLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress;
  if (!address) return false;
  const family = isIP(address);
  return family !== 0 && loopbackAddresses.check(address, family === 6 ? "ipv6" : "ipv4");
}

export function exactHttpOrigin(origin: unknown): origin is string {
  if (typeof origin !== "string") return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === "http:" || url.protocol === "https:");
  } catch { return false; }
}
