# Cloudflare deployment

The Worker handles Telegram webhooks and stores subscriptions in a SQLite Durable Object. GitHub Actions collects DTEK data in Chromium. Cloudflare's five-minute cron dispatches the GitHub workflow. Source data is a schedule, not a physical electricity sensor.

Deployment order matters:

1. Deploy `worker/wrangler.jsonc` using Node 22 or newer. The Worker can be deployed before its secrets exist; `/health` must report `ready: false` until they are configured.
2. Configure Worker secrets: `TELEGRAM_BOT_TOKEN`, `DTEK_ADDRESSES_JSON`, `STATE_KEY`, `WORKER_SECRET`, `WEBHOOK_SECRET`, `GITHUB_DISPATCH_TOKEN`. Use the existing state key, a random key for each of the two Worker secrets, and a GitHub fine-grained token restricted to this repository with Actions write permission. Never commit a secrets file.
3. Import the existing encrypted `bot.enc` from the `bot-state` branch by POSTing its JSON to `/admin/import`, authenticated by `X-Worker-Key`. Check `/admin/status` for the expected subscriptions before switching Telegram. Import is permitted only once.
4. Configure repository secrets `WORKER_URL` and `WORKER_SECRET`. Change the workflow collector to `node src/run-cloud.cjs` and pass these secrets to it. Stop the previous local polling service. Do not run `src/run.cjs` after switching to a webhook.
5. Set Telegram's webhook to the Worker `/telegram` URL, using `WEBHOOK_SECRET` as `secret_token`, `max_connections: 1`, and `allowed_updates: ["message", "callback_query"]`. Preserve pending updates. One webhook connection preserves update order across retries.
6. Verify `getWebhookInfo` has the expected URL and no delivery errors, and `/health` reports ready. Test the real group and private address menus, saving selections, and `/status`. Confirm Cloudflare's cron creates a successful GitHub workflow_dispatch run without a manual trigger.

Keep addresses and subscribers out of public logs. Only the encrypted migration snapshot may be read from GitHub publicly; subscription state subsequently lives in the Durable Object. Protect administrative and result routes with the separate Worker secret. Telegram webhooks use their own secret. Rotate the GitHub token before expiry to keep scheduled checks running.

## Deye inverter (optional)

1. Sign in at https://developer.deyecloud.com/app with the Deye Cloud account that owns the inverter and create an application to get its App ID and App Secret.
2. Deploy first: `npx wrangler deploy --config worker/wrangler.jsonc`. This adds the one-minute cron. Existing subscriptions are untouched.
3. Send `/inverter` to the bot in each chat that should receive alerts. The reply contains the chat ID.
4. Set the secrets with `npx wrangler secret put NAME --config worker/wrangler.jsonc`:
   - `DEYE_APP_ID`, `DEYE_APP_SECRET`, `DEYE_EMAIL`, `DEYE_PASSWORD`
   - `INVERTER_CHAT_IDS`: comma-separated chat IDs. Group IDs are negative.
   - `DEYE_DEVICE_SN`: only when the account has several inverters.
   - `DEYE_BASE_URL`: only outside the European data centre, for example `https://us1-developer.deyecloud.com/v1.0`.
   - `INVERTER_NAME`: optional name shown in messages, useful with several inverters.
   - `BATTERY_KWH`: usable battery capacity in kWh, for the runtime estimate. `BATTERY_RESERVE`: charge in percent at which the inverter stops discharging, 20 by default. Use `_2` to `_5` suffixes for other inverters.
   - More inverters: repeat with a `_2` to `_5` suffix. `DEYE_EMAIL_2` and `DEYE_PASSWORD_2` are required, `INVERTER_NAME_2` is recommended. `DEYE_APP_ID_2`, `DEYE_APP_SECRET_2`, `DEYE_BASE_URL_2` and `INVERTER_CHAT_IDS_2` default to the first inverter's values. `DEYE_DEVICE_SN_2` is needed only when that account has several inverters.
5. Within a couple of minutes each listed chat receives the current grid state. If not, send `/inverter`: it shows the reason. `/admin/status` also reports it.

The Worker makes about 45,000 Deye API requests a month regardless of the number of inverters. The access token is cached in the Durable Object, and a rejected login is retried only every 15 minutes.
