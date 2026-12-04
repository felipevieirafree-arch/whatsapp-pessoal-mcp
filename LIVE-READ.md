# WhatsApp pessoal — Live Read (isolated)
 
Status on 2026-12-04: isolated Worker deployed, NOT paired, no OWNER_PASSWORD configured, no ChatGPT app registered yet. Never use the old deployment to test.
 
- Worker: whatsapp-pessoal-live.felipevieirafree.workers.dev
- Source commit used for deployment: 82a4cd7be8def01c1eb0bc625ac221e727dd7d65
- Verified deployed version: af23806c-eaba-4734-ba14-f8179442ae97 (100%)
- Successful security-gated build: 8fd3d63a-f32e-469a-a2fe-2852451f4605
- npm audit after patch: 0 known vulnerabilities; synthetic scope tests and TypeScript check passed.
- Separate KV and Durable Object namespaces; no cron triggers, tail consumers, logpush or configured observability. Temporary build trigger removed.
- Source branch deliberately retains original dependency lock; the deployed dependency updates were applied in the build environment. Do not deploy directly with the old lock. Reproduce the validated procedure using the following explicit build command, then verify current audit output and test results before releasing:
 
```sh
npm ci
npm install --no-audit --save-exact @modelcontextprotocol/sdk@1.32.2 zod@4.6.6
npm audit fix --no-fund
npm audit --omit=dev --audit-level=high
node --experimental-strip-types test/live-filter.test.mts
npm run typecheck
npx wrangler deploy
```
 
No contents are intentionally persisted in this Worker. The schema has only account, meta, and encrypted auth tables. OAuth tokens and device credentials persist. Pairing disables full history; other queued messages may arrive in the linked-device library and are discarded without application-level body access. Selected messages may be retained by the ChatGPT service, not this Worker. Read results are partial, not evidence of complete history. No media content is downloaded in this version. History attempts require a matching anchor in the same request and WhatsApp may not return it. Never infer no messages from an empty response.
 
Owner action: set OWNER_PASSWORD directly as a Cloudflare secret (never in a chat), create a separate custom MCP plugin at /mcp using OAuth if account permits, pair the isolated instance. After pairing, validate using a new undisclosed self-chat message, scoped to the test interval, then check schema again. Do not use any other chat for testing. No real messages accessed or sent; live read, history and media remain untested. Old Worker and its stored messages are untouched.


## Pairing repair — 2026-12-04

- v0.1.1 deployed, version 40c17ed7-f711-44cb-aa49-2b9b3ab3f93f; build 72b7e5db-df11-454b-a8a7-f7f327986945 succeeded with scope tests, typecheck and zero known vulnerabilities after remediation.
- Browser pairing now exposes sanitized connection phase, numeric close status, a bounded QR timeout and an explicit retry. Network starts in the one-shot alarm context; QR and connection events are handled directly, independently of buffered history. Pairing is confirmed only after connection open and credential save.
- The prior isolated login had been configured as a plain-text variable. The latest deployment removes it. The new installation requires a fresh `LIVE_OWNER_PASSWORD` of type Secret. It uses an independent owner-live-v2 account; old browser/MCP grants no longer authorize access. No old account or message data was deleted. Do not reuse the previous password because plaintext configuration appeared in deployment output.
- No full history sync, no new message storage, no send tool, no scheduled pulls. Temporary build trigger removed. Real QR and self-chat acceptance are still pending owner action. The private ChatGPT app WhatsApp pessoal Live has been created; do not recreate the app unless necessary.
