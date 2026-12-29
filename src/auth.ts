// Logging in to PostgreSQL with a password: MD5 and SCRAM-SHA-256 (RFC 5802, RFC 7677).

import { hmac } from "@noble/hashes/hmac.js";
import { md5 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";

const utf8 = new TextEncoder();
const MAX_ITERATIONS = 1_000_000;

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export function md5Password(user: string, password: string, salt: Uint8Array): string {
  const inner = bytesToHex(md5(utf8.encode(password + user)));
  return `md5${bytesToHex(md5(concatBytes(utf8.encode(inner), salt)))}`;
}

/** PBKDF2 for one block. It rests now and then: an extension that computes for 2 seconds at once is stopped. */
export async function saltedPassword(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyed = hmac.create(sha256, utf8.encode(password));
  let last = keyed.clone().update(salt).update(new Uint8Array([0, 0, 0, 1])).digest();
  const result = last.slice();
  let since = Date.now();
  for (let i = 1; i < iterations; i++) {
    last = keyed.clone().update(last).digest();
    for (let j = 0; j < result.length; j++) result[j] ^= last[j];
    if (i % 64 === 0 && Date.now() - since > 50) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      since = Date.now();
    }
  }
  return result;
}

let nonces = 0;
/**
 * Extensions have no source of secure random numbers. This nonce isn't secret; it only has to differ each time, so that
 * an earlier login can't be replayed to us.
 */
function makeNonce(): string {
  nonces += 1;
  const seed = [Date.now(), nonces, ...Array.from({ length: 8 }, () => Math.random())].join();
  return toBase64(sha256(utf8.encode(seed))).slice(0, 24);
}

// Slow to compute, and each query tab logs in on its own. Kept in memory only, by a hash of the password.
const salted = new Map<string, Uint8Array>();

export class Scram {
  private readonly password: string;
  private readonly nonce: string;
  private readonly firstBare: string;
  private serverSignature = "";

  constructor(password: string, nonce = makeNonce()) {
    this.password = /^[\x20-\x7e]*$/.test(password) ? password : password.normalize("NFKC");
    this.nonce = nonce;
    // PostgreSQL takes the user from the startup message, not from here.
    this.firstBare = `n=,r=${this.nonce}`;
  }

  first(): string {
    return `n,,${this.firstBare}`;
  }

  /** The answer to the server's first message. */
  async final(serverFirst: string): Promise<string> {
    const parts = attributes(serverFirst);
    const [nonce, salt, iterations] = [parts.r ?? "", parts.s ?? "", Number(parts.i)];
    if (!nonce.startsWith(this.nonce) || nonce.length === this.nonce.length || !salt) throw new Error("Invalid SCRAM challenge");
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) throw new Error("Invalid SCRAM iteration count");

    const cacheKey = bytesToHex(sha256(utf8.encode(JSON.stringify([this.password, salt, iterations]))));
    let key = salted.get(cacheKey);
    if (!key) {
      key = await saltedPassword(this.password, fromBase64(salt), iterations);
      if (salted.size >= 50) salted.clear();
      salted.set(cacheKey, key);
    }

    const withoutProof = `c=biws,r=${nonce}`;
    const message = utf8.encode(`${this.firstBare},${serverFirst},${withoutProof}`);
    const clientKey = hmac(sha256, key, utf8.encode("Client Key"));
    const signature = hmac(sha256, sha256(clientKey), message);
    const proof = clientKey.map((byte, i) => byte ^ signature[i]);
    this.serverSignature = toBase64(hmac(sha256, hmac(sha256, key, utf8.encode("Server Key")), message));
    return `${withoutProof},p=${toBase64(proof)}`;
  }

  /** Whether the server knew the password too. If not, it isn't the server it claims to be. */
  verify(serverFinal: string): boolean {
    return this.serverSignature !== "" && attributes(serverFinal).v === this.serverSignature;
  }
}

function attributes(message: string): Record<string, string | undefined> {
  return Object.fromEntries(message.split(",").map((part) => [part.slice(0, 1), part.slice(2)]));
}
