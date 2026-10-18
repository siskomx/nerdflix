import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const kdf = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const validPin = (p: unknown): p is string => typeof p === "string" && /^\d{4,8}$/.test(p);

/** "salt:hash" in hex. */
export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await kdf(pin, salt, 32)).toString("hex")}`;
}

export async function checkPin(pin: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, "hex");
  const got = await kdf(pin, Buffer.from(salt, "hex"), want.length);
  return want.length === got.length && timingSafeEqual(want, got);
}
