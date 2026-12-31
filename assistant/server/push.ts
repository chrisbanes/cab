import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

/**
 * Web Push for the assistant: RFC 8291 payload encryption and RFC 8292 VAPID on node:crypto,
 * copied and trimmed from the legacy operator's `src/standalone/web-push.ts`.
 */

const RECORD_SIZE = 4096;
const TAG_LENGTH = 16;
/** Push services must accept 4096 bytes in all: the header, the delimiter and the tag come out of it. */
const HEADER_LENGTH = 16 + 4 + 1 + 65;
const PUSH_PLAINTEXT_LIMIT = 4096 - HEADER_LENGTH - 1 - TAG_LENGTH;
const MAX_ENDPOINT_LENGTH = 2048;
const KEY_FILE_FORMAT = "cab-assistant-push-vapid";
const MAX_KEY_FILE_BYTES = 4_096;
const VAPID_LIFETIME_MS = 12 * 60 * 60 * 1000;

/** Exact hosts of the browser vendors' push services, and the domains whose subdomains qualify. */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
];
const PUSH_DOMAINS = ["push.apple.com", "notify.windows.com"];

const pushHostAllowed = (host: string) =>
  PUSH_HOSTS.includes(host) ||
  PUSH_DOMAINS.some((domain) => host.endsWith(`.${domain}`));

const b64 = (value: Buffer) => value.toString("base64url");

/** Thrown for a subscription the service must not store; callers answer `invalid-input`. */
export class InvalidSubscription extends Error {}

/** Strict base64url of an exact length; trailing padding some browsers add is tolerated. */
function decodeKey(value: string, length: number): Buffer {
  const text = value.replace(/={0,2}$/, "");
  const decoded = Buffer.from(text, "base64url");
  if (decoded.length !== length || b64(decoded) !== text)
    throw new InvalidSubscription();
  return decoded;
}

export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * The only door an endpoint passes through before it is stored, fetched or looked up: https on a
 * vendor host, nothing else; no port, userinfo, fragment or IP literal. Returns the stored
 * spelling, so every route finds the same row. The raw text is matched before URL parsing
 * because parsing hides an explicit default port.
 */
export function canonicalEndpoint(endpoint: string): string {
  const shape =
    /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*)?(\?[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*)?$/.exec(
      endpoint,
    );
  if (!shape || endpoint.length > MAX_ENDPOINT_LENGTH)
    throw new InvalidSubscription();
  const hostText = shape[1] ?? "";
  if (
    hostText.length > 253 ||
    hostText.split(".").some((label) => !label || label.length > 63)
  )
    throw new InvalidSubscription();
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new InvalidSubscription();
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.href.length > MAX_ENDPOINT_LENGTH ||
    url.hostname !== hostText.toLowerCase() ||
    !pushHostAllowed(url.hostname)
  )
    throw new InvalidSubscription();
  return url.href;
}

/** A subscription with its endpoint canonical and its keys a P-256 point and 16-byte secret. */
export function validateSubscription(input: Subscription): Subscription {
  const endpoint = canonicalEndpoint(input.endpoint);
  const p256dh = decodeKey(input.p256dh, 65);
  const auth = decodeKey(input.auth, 16);
  if (p256dh[0] !== 4) throw new InvalidSubscription();
  try {
    // A trial agreement proves the bytes are a point on the curve.
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(p256dh);
  } catch {
    throw new InvalidSubscription();
  }
  return { endpoint, p256dh: b64(p256dh), auth: b64(auth) };
}

const hkdf = (ikm: Buffer, salt: Buffer, info: Buffer, length: number) =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

/** RFC 8291 `aes128gcm`: ECDH P-256 against the subscription, HKDF-SHA-256, one 4096-byte record. */
export function encryptPayload(
  subscription: Pick<Subscription, "p256dh" | "auth">,
  plaintext: string,
): Buffer {
  const data = Buffer.from(plaintext);
  if (data.length > PUSH_PLAINTEXT_LIMIT)
    throw new Error("Push payload too large");
  const uaPublic = decodeKey(subscription.p256dh, 65);
  const authSecret = decodeKey(subscription.auth, 16);
  const ephemeral = createECDH("prime256v1");
  ephemeral.generateKeys();
  const asPublic = ephemeral.getPublicKey();
  const salt = randomBytes(16);
  const shared = ephemeral.computeSecret(uaPublic);
  const ikm = hkdf(
    shared,
    authSecret,
    Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]),
    32,
  );
  const key = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([data, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

export interface VapidKeys {
  /** The uncompressed P-256 public key, base64url. */
  publicKey: string;
  sign(data: Buffer): Buffer;
}

const keyFileSchema = z
  .object({
    format: z.literal(KEY_FILE_FORMAT),
    version: z.literal(1),
    privateKey: z.string().length(43),
    publicKey: z.string().length(87),
  })
  .strict();

function vapidKeysFrom(privateKey: Buffer, publicKey: string): VapidKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  const pub = ecdh.getPublicKey();
  if (b64(pub) !== publicKey) throw new Error("VAPID key file is corrupt");
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64(pub.subarray(1, 33)),
      y: b64(pub.subarray(33, 65)),
      d: b64(privateKey),
    },
    format: "jwk",
  });
  return {
    publicKey: b64(pub),
    sign: (data) => sign("sha256", data, { key, dsaEncoding: "ieee-p1363" }),
  };
}

/** Reads the key file only when it is a regular, owner-only file this user owns; undefined when absent. */
async function readKeyFile(file: string): Promise<string | undefined> {
  const owner = process.getuid?.();
  if (owner === undefined) throw new Error("Unsupported platform");
  let before: Awaited<ReturnType<typeof lstat>>;
  try {
    before = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const unsafe = (stat: typeof before) =>
    !stat.isFile() ||
    stat.uid !== owner ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size > MAX_KEY_FILE_BYTES;
  if (unsafe(before) || before.isSymbolicLink())
    throw new Error("VAPID key file is unsafe");
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const actual = await handle.stat();
    if (
      unsafe(actual) ||
      actual.dev !== before.dev ||
      actual.ino !== before.ino
    )
      throw new Error("VAPID key file is unsafe");
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

/** The link() step creates the final name without replacing a file a racing creator made. */
async function createKeyFile(file: string): Promise<void> {
  // The full 32-byte scalar is kept as generated: ECDH.getPrivateKey() drops leading zero bytes.
  const privateKey = randomBytes(32);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  const contents = `${JSON.stringify({
    format: KEY_FILE_FORMAT,
    version: 1,
    privateKey: b64(privateKey),
    publicKey: b64(ecdh.getPublicKey()),
  })}\n`;
  const temporary = join(
    dirname(file),
    `.${basename(file)}.${randomBytes(16).toString("hex")}.tmp`,
  );
  // Every path removes the temporary file, so a failed write never leaves key material behind.
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(contents, { encoding: "utf8" });
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

/**
 * The service's VAPID key pair, kept only in this owner-only file (created on first use). An
 * unsafe, corrupt or unreadable file fails closed with an error that names no key.
 */
export async function loadOrCreateVapidKeys(file: string): Promise<VapidKeys> {
  try {
    let contents = await readKeyFile(file);
    if (contents === undefined) {
      await createKeyFile(file);
      contents = await readKeyFile(file);
    }
    const record = keyFileSchema.parse(JSON.parse(contents ?? ""));
    return vapidKeysFrom(decodeKey(record.privateKey, 32), record.publicKey);
  } catch {
    throw new Error("VAPID keys unavailable");
  }
}

/** `Authorization: vapid t=<ES256 JWT>, k=<public key>` for the endpoint's origin. */
function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  now: number,
  subject: string,
): string {
  const encode = (value: object) =>
    b64(Buffer.from(JSON.stringify(value), "utf8"));
  const input = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: new URL(endpoint).origin,
    exp: Math.floor((now + VAPID_LIFETIME_MS) / 1000),
    sub: subject,
  })}`;
  return `vapid t=${input}.${b64(keys.sign(Buffer.from(input)))}, k=${keys.publicKey}`;
}

export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}
/** A push service's status, or undefined when it could not be reached; never an error message. */
export type PushTransport = (
  request: PushRequest,
  signal: AbortSignal,
) => Promise<number | undefined>;

/**
 * Posts the encrypted body once. Redirects are never followed, the response body is discarded,
 * and of a fetch error (which can carry the endpoint URL) only its code or name is logged.
 */
export const fetchPushTransport: PushTransport = async (request, signal) => {
  try {
    const response = await fetch(request.endpoint, {
      method: "POST",
      headers: request.headers,
      body: new Uint8Array(request.body),
      redirect: "manual",
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  } catch (error) {
    // Only the error's code or kind: its message can carry the endpoint.
    const { name, cause } = error as {
      name: string;
      cause?: { code?: string };
    };
    console.warn(`cab-assistant: push send failed: ${cause?.code ?? name}`);
    return undefined;
  }
};

/**
 * One encrypted, VAPID-signed push request carrying `payload` to a subscription; `subject` is the
 * operator's contact URI, the JWT's `sub`.
 */
export function pushRequest(
  subscription: Subscription,
  payload: string,
  keys: VapidKeys,
  now: number,
  subject: string,
): PushRequest {
  return {
    endpoint: subscription.endpoint,
    headers: {
      authorization: vapidAuthorization(
        subscription.endpoint,
        keys,
        now,
        subject,
      ),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "86400",
      urgency: "high",
    },
    body: encryptPayload(subscription, payload),
  };
}
