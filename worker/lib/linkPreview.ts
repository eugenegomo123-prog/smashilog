// The card chat apps show for a shared link (Messenger, Viber, Telegram...). They read
// a few <meta> tags from the page without running it, so for them -- and only them --
// the Worker fills in the picture's full address and, on a join link, the session's
// name. People opening the link get the normal page untouched. Pure.

const PREVIEW_READERS =
  /facebookexternalhit|facebot|whatsapp|viber|telegrambot|twitterbot|slackbot|discordbot|linkedinbot|skypeuripreview|line-poker|line\/|redditbot|pinterest|applebot|googlebot|bingbot/i;

export function isPreviewReader(userAgent: string | null | undefined): boolean {
  return !!userAgent && PREVIEW_READERS.test(userAgent);
}

function escapeAttribute(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// `sessionName`: only ever given for an ordinary session -- a private one's name stays
// private (see the route in worker/index.ts).
export function fillPreview(html: string, origin: string, sessionName: string | null): string {
  let page = html.replaceAll('content="/og.jpg"', `content="${escapeAttribute(origin)}/og.jpg"`);
  if (sessionName) {
    const title = escapeAttribute(`Join ${sessionName} on Smashilog`);
    // Replacement functions, so a "$" in a session name is just a "$".
    page = page.replace(/(<meta property="og:title" content=")[^"]*"/, (_all, start: string) => `${start}${title}"`);
    page = page.replace(
      /(<meta property="og:description" content=")[^"]*"/,
      (_all, start: string) => `${start}Tap to pick your name and see the queue, courts and rankings."`,
    );
  }
  return page;
}
