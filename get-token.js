#!/usr/bin/env node
// Interactive helper to obtain a Google OAuth refresh token for the
// Search Console API. Run it once, follow the browser prompt, and it will
// print a ready-to-use config.json block.
//
//   node get-token.js
//
// It starts a tiny local web server on http://localhost:5858 to catch the
// OAuth redirect, so you don't have to copy any code by hand.

import { createServer } from "http";
import { google } from "googleapis";
import { createInterface } from "readline";

const REDIRECT_PORT = 5858;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/oauth2callback`;
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    })
  );
}

console.log(`
This helper will obtain a Google OAuth *refresh token* for Search Console.

Before you start you need an OAuth client (type "Desktop app" or "Web app")
from the Google Cloud Console. See the README section "Getting credentials".

IMPORTANT: in the Google Cloud Console, add this exact redirect URI to your
OAuth client:

    ${REDIRECT_URI}
`);

const clientId = await ask("CLIENT_ID: ");
const clientSecret = await ask("CLIENT_SECRET: ");
const sitesInput = await ask(
  "SITE_URL(s), comma-separated for multiple (e.g. https://example.com/, sc-domain:example.com): "
);
const sites = sitesInput
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!clientId || !clientSecret) {
  console.error("CLIENT_ID and CLIENT_SECRET are required.");
  process.exit(1);
}

const oauth2 = new google.auth.OAuth2(clientId, clientSecret, REDIRECT_URI);

const authUrl = oauth2.generateAuthUrl({
  access_type: "offline",
  prompt: "consent", // force a refresh_token even on repeat runs
  scope: [SCOPE],
});

console.log(`
Open this URL in your browser and grant access:

${authUrl}

Waiting for the redirect on ${REDIRECT_URI} ...
`);

const code = await new Promise((resolve, reject) => {
  const srv = createServer((req, res) => {
    if (!req.url.startsWith("/oauth2callback")) {
      res.writeHead(404).end();
      return;
    }
    const url = new URL(req.url, REDIRECT_URI);
    const err = url.searchParams.get("error");
    const got = url.searchParams.get("code");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<html><body style="font-family:sans-serif"><h2>${
        got ? "Done — you can close this tab." : "Authorization failed."
      }</h2></body></html>`
    );
    srv.close();
    if (err) reject(new Error(err));
    else resolve(got);
  });
  srv.listen(REDIRECT_PORT);
});

const { tokens } = await oauth2.getToken(code);

if (!tokens.refresh_token) {
  console.error(
    "\nNo refresh_token was returned. Revoke previous access at " +
      "https://myaccount.google.com/permissions and run this again."
  );
  process.exit(1);
}

// One site → SITE_URL; several → SITES array.
const siteField =
  sites.length <= 1
    ? `  "SITE_URL": ${JSON.stringify(sites[0] ?? "")}`
    : `  "SITES": ${JSON.stringify(sites)}`;

console.log(`
Success! Save the following as config.json:

{
  "CLIENT_ID": ${JSON.stringify(clientId)},
  "CLIENT_SECRET": ${JSON.stringify(clientSecret)},
  "REFRESH_TOKEN": ${JSON.stringify(tokens.refresh_token)},
${siteField}
}
`);
process.exit(0);
