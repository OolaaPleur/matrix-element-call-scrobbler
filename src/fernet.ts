// Fernet (https://github.com/fernet/spec) on node:crypto, byte-compatible with Python's
// cryptography.fernet: the Last.fm session keys in scrobbler.db are stored as Fernet tokens.
// Token = base64url( 0x80 | time(8, big endian) | iv(16) | AES-128-CBC(PKCS7) | HMAC-SHA256(32) ).
// Key   = base64url( signing key(16) | encryption key(16) ), 44 characters.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export class InvalidToken extends Error {
  constructor() {
    super("Invalid Fernet token (wrong key or damaged data)");
    this.name = "InvalidToken";
  }
}

// Python's urlsafe_b64decode is lenient about missing padding only through us; be explicit
function b64urlDecode(s: string): Buffer {
  if (!/^[A-Za-z0-9_=-]*$/.test(s)) throw new Error("not base64url");
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

const b64urlEncode = (b: Buffer): string => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

export class Fernet {
  private readonly signingKey: Buffer;
  private readonly encryptionKey: Buffer;

  constructor(key: string | Buffer) {
    const text = (typeof key === "string" ? key : key.toString("utf8")).trim();
    let raw: Buffer;
    try {
      raw = b64urlDecode(text);
    } catch {
      throw new Error("Fernet key must be 32 url-safe base64-encoded bytes.");
    }
    if (raw.length !== 32) throw new Error("Fernet key must be 32 url-safe base64-encoded bytes.");
    this.signingKey = raw.subarray(0, 16);
    this.encryptionKey = raw.subarray(16);
  }

  static generateKey(): string {
    return b64urlEncode(randomBytes(32));
  }

  encrypt(plaintext: string | Buffer, now = Math.floor(Date.now() / 1000), iv: Buffer = randomBytes(16)): Buffer {
    const cipher = createCipheriv("aes-128-cbc", this.encryptionKey, iv);
    const ct = Buffer.concat([cipher.update(typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext), cipher.final()]);
    const time = Buffer.alloc(8);
    time.writeBigUInt64BE(BigInt(now));
    const body = Buffer.concat([Buffer.from([0x80]), time, iv, ct]);
    const mac = createHmac("sha256", this.signingKey).update(body).digest();
    return Buffer.from(b64urlEncode(Buffer.concat([body, mac])), "ascii");
  }

  // No TTL, like the Python bot (Fernet.decrypt without ttl)
  decrypt(token: Buffer | string): string {
    let data: Buffer;
    try {
      data = b64urlDecode((typeof token === "string" ? token : token.toString("latin1")).trim());
    } catch {
      throw new InvalidToken();
    }
    if (data.length < 1 + 8 + 16 + 32 || data[0] !== 0x80) throw new InvalidToken();
    const body = data.subarray(0, data.length - 32);
    const mac = data.subarray(data.length - 32);
    const expected = createHmac("sha256", this.signingKey).update(body).digest();
    if (!timingSafeEqual(mac, expected)) throw new InvalidToken();
    const iv = body.subarray(9, 25);
    const ct = body.subarray(25);
    if (ct.length === 0 || ct.length % 16 !== 0) throw new InvalidToken();
    try {
      const decipher = createDecipheriv("aes-128-cbc", this.encryptionKey, iv);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    } catch {
      throw new InvalidToken();
    }
  }
}
