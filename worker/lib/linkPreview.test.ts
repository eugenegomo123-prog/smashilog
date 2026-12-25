// Unit tests for shared-link previews (worker/lib/linkPreview.ts). Same stand-in
// vitest-style describe / it / expect as the other test files here.

import { describe, it, expect } from "vitest";
import { fillPreview, isPreviewReader } from "./linkPreview";

const HTML =
  '<meta property="og:title" content="Smashilog" />\n<meta property="og:description" content="x" />\n<meta property="og:image" content="/og.jpg" />';

describe("isPreviewReader", () => {
  it("knows chat apps' preview readers from people's phones", () => {
    expect(isPreviewReader("facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)")).toBe(true);
    expect(isPreviewReader("TelegramBot (like TwitterBot)")).toBe(true);
    expect(
      isPreviewReader("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"),
    ).toBe(false);
    expect(isPreviewReader(null)).toBe(false);
  });
});

describe("fillPreview", () => {
  it("gives the picture a full address and leaves the rest alone without a session", () => {
    const page = fillPreview(HTML, "https://smash.example", null);
    expect(page.includes('content="https://smash.example/og.jpg"')).toBe(true);
    expect(page.includes('og:title" content="Smashilog"')).toBe(true);
  });
  it("puts the session's name in, safely", () => {
    const page = fillPreview(HTML, "https://smash.example", 'Fri "$1" <b>Smash</b>');
    expect(page.includes('content="Join Fri &quot;$1&quot; &lt;b&gt;Smash&lt;/b&gt; on Smashilog"')).toBe(true);
  });
});
