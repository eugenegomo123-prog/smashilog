// Sending one alert to one phone (Web Push), with nothing but the Web Crypto built into
// Workers. Two standards: the message is encrypted so only that phone can read it
// (RFC 8291 / RFC 8188 "aes128gcm"), and the request is signed so the phone's push
// service knows it comes from this app (RFC 8292 "VAPID"). Tested against the worked
// example in RFC 8291.

export type PushSubscriptionKeys = { endpoint: string; p256dh: string; auth: string };
// Base64url: the public point (65 bytes) and the private number (32 bytes) of a P-256 key.
export type PushKeys = { publicKey: string; privateKey: string };

const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

function privateJwk(keys: PushKeys): JsonWebKey {
  const point = fromBase64Url(keys.publicKey);
  return {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(point.slice(1, 33)),
    y: toBase64Url(point.slice(33, 65)),
    d: keys.privateKey,
  };
}

export async function createPushKeys(): Promise<PushKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const point = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: toBase64Url(new Uint8Array(point)), privateKey: jwk.d as string };
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, secret: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

// `fixed` replaces the one-time key and salt with known ones -- only for the test.
export async function encryptPush(
  message: string,
  to: Pick<PushSubscriptionKeys, "p256dh" | "auth">,
  fixed?: { keys: PushKeys; salt: Uint8Array<ArrayBuffer> },
): Promise<Uint8Array<ArrayBuffer>> {
  const once = fixed?.keys ?? (await createPushKeys());
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const ours = await crypto.subtle.importKey("jwk", privateJwk(once), curve, false, ["deriveBits"]);
  const theirPoint = fromBase64Url(to.p256dh);
  const theirs = await crypto.subtle.importKey("raw", theirPoint, curve, false, []);
  // workers-types names this field `$public`; the runtime (and every browser) reads `public`.
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: theirs } as unknown as SubtleCryptoDeriveKeyAlgorithm, ours, 256),
  );
  const ourPoint = fromBase64Url(once.publicKey);
  const secret = await hkdf(
    fromBase64Url(to.auth),
    shared,
    join(encoder.encode("WebPush: info\0"), theirPoint, ourPoint),
    32,
  );
  const contentKey = await hkdf(salt, secret, encoder.encode("Content-Encoding: aes128gcm\0") as Uint8Array<ArrayBuffer>, 16);
  const nonce = await hkdf(salt, secret, encoder.encode("Content-Encoding: nonce\0") as Uint8Array<ArrayBuffer>, 12);
  const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    aes,
    join(encoder.encode(message), new Uint8Array([2])), // 2 = "this is the last piece"
  );
  // Header: salt, record size (4096), our public key; then the sealed message.
  return join(salt, new Uint8Array([0, 0, 16, 0, ourPoint.length]), ourPoint, new Uint8Array(sealed));
}

// The signed "this is Smashilog" pass for one push service, good for 12 hours.
export async function vapidHeader(endpoint: string, contact: string, keys: PushKeys, now = Date.now()): Promise<string> {
  const part = (value: object) => toBase64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: contact,
  })}`;
  const key = await crypto.subtle.importKey("jwk", privateJwk(keys), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(unsigned));
  return `vapid t=${unsigned}.${toBase64Url(new Uint8Array(signature))}, k=${keys.publicKey}`;
}

// The Worker only ever sends to the browsers' own push services. The address comes from
// the phone, so without this anyone could make the Worker call any address they like.
const PUSH_SERVICES = [
  "fcm.googleapis.com", // Chrome, Edge, Samsung Internet on Android
  "push.apple.com", // iPhone, iPad, Safari
  "push.services.mozilla.com", // Firefox
  "notify.windows.com", // Edge on Windows
];
export function isPushService(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return (
      url.protocol === "https:" &&
      url.port === "" &&
      PUSH_SERVICES.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

// "gone" = this phone turned alerts off or the sign-up no longer works: forget it.
export async function sendPush(
  to: PushSubscriptionKeys,
  message: string,
  contact: string,
  keys: PushKeys,
): Promise<"sent" | "gone" | "failed"> {
  const res = await fetch(to.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(to.endpoint, contact, keys),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "300", // a phone without signal for longer than this has missed its moment
      Urgency: "high",
      Topic: "smashilog", // an undelivered older alert is replaced, not stacked
    },
    body: await encryptPush(message, to),
  });
  if (res.ok) return "sent";
  if (res.status === 404 || res.status === 410 || res.status === 403) return "gone";
  console.error("Push service refused an alert:", res.status, (await res.text().catch(() => "")).slice(0, 200));
  return "failed";
}
