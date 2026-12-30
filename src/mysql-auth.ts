// Logging in to MySQL with a password: mysql_native_password, caching_sha2_password and sha256_password.
// Without TLS, the last two send the password encrypted with the server's RSA key (OAEP with SHA-1, as the server expects).

import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

const utf8 = new TextEncoder();

const xor = (data: Uint8Array, key: Uint8Array): Uint8Array => data.map((byte, i) => byte ^ key[i % key.length]);

/** SHA1(password) XOR SHA1(nonce + SHA1(SHA1(password))); nothing for an empty password. */
export function nativePassword(password: string, nonce: Uint8Array): Uint8Array {
  if (!password) return new Uint8Array(0);
  const once = sha1(utf8.encode(password));
  return xor(once, sha1(concatBytes(nonce, sha1(once))));
}

/** SHA256(password) XOR SHA256(SHA256(SHA256(password)) + nonce); nothing for an empty password. */
export function sha2Password(password: string, nonce: Uint8Array): Uint8Array {
  if (!password) return new Uint8Array(0);
  const once = sha256(utf8.encode(password));
  return xor(once, sha256(concatBytes(sha256(once), nonce)));
}

/** The password as it is, for a connection that nobody else can read. */
export const plainPassword = (password: string): Uint8Array => utf8.encode(`${password}\0`);

// ── RSA ──────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Der {
  tag: number;
  body: Uint8Array;
}

/** The parts of a DER sequence. */
function readDer(bytes: Uint8Array): Der[] {
  const parts: Der[] = [];
  let at = 0;
  while (at < bytes.length) {
    const tag = bytes[at++];
    let length = bytes[at++];
    if (length & 0x80) {
      const count = length & 0x7f;
      if (count > 4) throw new Error("bad key");
      length = 0;
      for (let i = 0; i < count; i++) length = length * 256 + bytes[at++];
    }
    if (at + length > bytes.length) throw new Error("bad key");
    parts.push({ tag, body: bytes.subarray(at, at + length) });
    at += length;
  }
  return parts;
}

const toBigInt = (bytes: Uint8Array): bigint => (bytes.length ? BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`) : 0n);

function toBytes(value: bigint, length: number): Uint8Array {
  const hex = value.toString(16).padStart(length * 2, "0");
  return Uint8Array.from({ length }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/** `-----BEGIN PUBLIC KEY-----` (SubjectPublicKeyInfo) or `-----BEGIN RSA PUBLIC KEY-----` (PKCS #1). */
export function readPublicKey(pem: string): { n: bigint; e: bigint } {
  const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  let [top] = readDer(der);
  let parts = readDer(top.body);
  // SubjectPublicKeyInfo: the algorithm, then the PKCS #1 key in a bit string that starts with the count of unused bits.
  if (parts[0]?.tag === 0x30 && parts[1]?.tag === 0x03) {
    [top] = readDer(parts[1].body.subarray(1));
    parts = readDer(top.body);
  }
  if (parts[0]?.tag !== 0x02 || parts[1]?.tag !== 0x02) throw new Error("The server's key isn't an RSA key.");
  return { n: toBigInt(parts[0].body), e: toBigInt(parts[1].body) };
}

function power(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  base %= modulus;
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

function mgf1(seed: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let counter = 0, at = 0; at < length; counter++, at += 20) {
    const block = sha1(concatBytes(seed, Uint8Array.of(counter >>> 24, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255)));
    out.set(block.subarray(0, Math.min(20, length - at)), at);
  }
  return out;
}

let seeds = 0;
/**
 * Extensions have no source of secure random numbers. The seed only makes the same password encrypt differently each time;
 * this is used only where the user chose a connection without TLS.
 */
function seed(): Uint8Array {
  seeds += 1;
  return sha256(utf8.encode([Date.now(), seeds, ...Array.from({ length: 16 }, () => Math.random())].join())).subarray(0, 20);
}

/** RSAES-OAEP with SHA-1 (RFC 8017). */
export function rsaEncrypt(pem: string, message: Uint8Array, random = seed()): Uint8Array {
  const { n, e } = readPublicKey(pem);
  const k = Math.ceil(n.toString(16).length / 2);
  if (message.length > k - 42) throw new Error("The password is too long for the server's key.");
  const db = concatBytes(sha1(new Uint8Array(0)), new Uint8Array(k - message.length - 42), Uint8Array.of(1), message);
  const maskedDb = xor(db, mgf1(random, db.length));
  const maskedSeed = xor(random, mgf1(maskedDb, 20));
  return toBytes(power(toBigInt(concatBytes(Uint8Array.of(0), maskedSeed, maskedDb)), e, n), k);
}

/** What caching_sha2_password and sha256_password send without TLS: the password XOR the nonce, encrypted. */
export const encryptedPassword = (pem: string, password: string, nonce: Uint8Array): Uint8Array => rsaEncrypt(pem, xor(plainPassword(password), nonce));
