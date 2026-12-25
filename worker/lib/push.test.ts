// Unit tests for sending phone alerts (worker/lib/push.ts), against the worked example in
// RFC 8291 section 5. Same stand-in vitest-style describe / it / expect as the others.

import { describe, it, expect } from "vitest";
import { createPushKeys, encryptPush, fromBase64Url, isPushService, toBase64Url, vapidHeader } from "./push";

describe("encryptPush", () => {
  it("produces exactly the message in RFC 8291's example", async () => {
    const sealed = await encryptPush(
      "When I grow up, I want to be a watermelon",
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      {
        keys: {
          publicKey: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
          privateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
        },
        salt: fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw"),
      },
    );
    expect(toBase64Url(sealed)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });
});

describe("vapidHeader", () => {
  it("is signed with the app's own key, for that push service only", async () => {
    const keys = await createPushKeys();
    const header = await vapidHeader("https://web.push.apple.com/abc", "https://smash.example", keys, 1_800_000_000_000);
    const [, token, publicKey] = /^vapid t=(.+), k=(.+)$/.exec(header)!;
    const [head, claims, signature] = token.split(".");
    expect(publicKey).toBe(keys.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(claims)))).toEqual({
      aud: "https://web.push.apple.com",
      exp: 1_800_043_200,
      sub: "https://smash.example",
    });
    const key = await crypto.subtle.importKey(
      "raw",
      fromBase64Url(publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const good = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      fromBase64Url(signature),
      new TextEncoder().encode(`${head}.${claims}`),
    );
    expect(good).toBe(true);
  });
});

describe("isPushService", () => {
  it("allows the browsers' push services and nothing else", () => {
    expect(isPushService("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isPushService("https://web.push.apple.com/abc")).toBe(true);
    expect(isPushService("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isPushService("https://evil.example/fcm.googleapis.com")).toBe(false);
    expect(isPushService("https://notfcm.googleapis.com.evil.example/")).toBe(false);
    expect(isPushService("http://fcm.googleapis.com/abc")).toBe(false);
    expect(isPushService("nonsense")).toBe(false);
  });
});
