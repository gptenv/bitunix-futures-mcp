# Bitunix Pro Futures MCP Server

Remote Model Context Protocol (MCP) server for [Bitunix Pro Futures](https://fapi.bitunix.com). The primary runtime is a **Cloudflare Worker** that exposes Streamable HTTP at `/mcp`. Grok Bot chats and scheduled automations can connect to that URL, read market data, inspect a futures account, scan liquid USDT perpetuals, and place **guarded** trades.

Bitunix does **not** offer OAuth2 for this API. Private endpoints authenticate with `BITUNIX_API_KEY` and `BITUNIX_API_SECRET` using Bitunix's double-SHA256 request signing. The Worker signs requests with Web Crypto (`crypto.subtle`).

This is decision-support and execution tooling. Futures trading can lose the entire margin allocated to a position, including through liquidation. Nothing here is a promise of profit.

A thin local stdio entrypoint is also included for development (`node dist/index.js`).

## Safety defaults

| Control | Default | Effect |
| --- | --- | --- |
| `dryRun` | `true` | Order, leverage, TP/SL, cancel, and close writes are simulated. The server returns the exact payload and risk checks without calling live Bitunix trade endpoints. |
| `preauthorizedTrading` | `false` | Tools called with `source: "automated"` cannot open risk until you opt in. |
| `maxLeverage` | `5` | Hard ceiling `10`. Requests above the policy max are rejected. |
| `preferredMarginMode` | `ISOLATED` | Mapped to Bitunix `ISOLATION` on the wire. |
| `positionMode` | `HEDGE` | Supports simultaneous long and short inventory. |
| `minUnallocatedReserveUsdt` | `100` | User-definable reserve floor (`>= 0`). `0` selects the automatic hard minimum. Effective floor is `max(user floor, hard minimum)` and is enforced for manual and autonomous opens. |
| `maxMarginPerTradeUsdt` | `100` | Per-order initial-margin cap. |
| `maxTotalOpenMarginUsdt` | `280` | Account-level open-margin cap. |
| `maxDailyLossUsdt` | `25` | Blocks new opens after the trading-day realized + unrealized loss reaches this amount. The day boundary uses `dailyLossTimezone` (`America/Toronto` by default, or `UTC`). Closes, reduce-only orders, and cancels stay allowed. |
| `dailyLossTimezone` | `America/Toronto` | Aligns the daily-loss circuit breaker with the configured local trading day. |
| `requireStopLoss` | `true` | Opening orders need `slPrice` on the correct side of entry. |

Live trading is a two-step opt-in: set `dryRun` to `false`, and for automations also set `preauthorizedTrading` to `true`.

Risk policy is stored in the Worker KV binding `POLICY_KV`. If that binding is missing (local tests, or a Worker deployed without KV), the server falls back to safe in-memory defaults.

## Bitunix API key setup

1. Sign in to Bitunix and create an API key.
2. Enable **Futures Trade** permission **only**.
3. Leave **Withdrawals disabled**.
4. Enable an **IP whitelist**. For a deployed Worker, whitelist Cloudflare egress if Bitunix supports it, or follow Bitunix's current API IP guidance.
5. Store the key and secret as Worker secrets. Never paste the secret into chat, command arguments, git, or `wrangler.jsonc`.

Official docs:

- Introduction: https://www.bitunix.com/api-docs/futures/common/introduction.html
- Signature: https://www.bitunix.com/api-docs/futures/common/sign.html
- OpenAPI hub: https://openapidoc.bitunix.com

## Requirements

- Node.js 20+
- npm
- A Cloudflare account (for deploy)
- Wrangler, installed locally by `npm install`

## Install, build, and test

```bash
git clone <this-repo>
cd bitunix-futures-mcp
npm install
npm test
npm run build
```

`npm run build` compiles the optional stdio bundle and runs `wrangler deploy --dry-run`.

## Cloudflare Worker deployment

1. Log in to Cloudflare:

```bash
npx wrangler login
```

2. Create a KV namespace for the risk policy and copy the namespace id into `wrangler.jsonc` under `kv_namespaces` (`binding` must stay `POLICY_KV`):

```bash
npx wrangler kv namespace create POLICY_KV
```

Replace the placeholder `id` in `wrangler.jsonc` with the id Wrangler prints. Do not commit real account ids or secrets.

3. Store Worker secrets (Wrangler prompts for each value; do not pass secrets on the command line):

```bash
npx wrangler secret put BITUNIX_API_KEY
npx wrangler secret put BITUNIX_API_SECRET
npx wrangler secret put MCP_AUTH_TOKEN
```

Use a long random value for `MCP_AUTH_TOKEN`. `/mcp` rejects requests that do not send `Authorization: Bearer <MCP_AUTH_TOKEN>`. Comparison is constant-time.

4. Deploy:

```bash
npx wrangler deploy
```

5. Confirm health (no auth required):

```bash
curl https://bitunix-futures-mcp.<your-subdomain>.workers.dev/health
```

The MCP endpoint is:

```text
https://bitunix-futures-mcp.<your-subdomain>.workers.dev/mcp
```

### Local Worker development

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars with local placeholder or real values; never commit .dev.vars
npx wrangler dev
```

Local endpoints: `http://127.0.0.1:8787/health` and `http://127.0.0.1:8787/mcp`.

## Connect the deployed Worker to Grok Bot

Grok Bot supports remote Streamable HTTP MCP servers.

1. Open **Connect apps**.
2. Choose **Add a custom connector**.
3. Name: `bitunix-futures`.
4. Type: **Remote HTTPS**.
5. Server URL: `https://bitunix-futures-mcp.<your-subdomain>.workers.dev/mcp`
6. Add HTTP header:
   - `Authorization`: `Bearer <MCP_AUTH_TOKEN>`

You can also tell Grok Bot in chat to add a remote MCP server at that `/mcp` URL and store the bearer token as a connector header, not in the URL.

Scheduled automations can call the same tools. Pass `source: "automated"` on write tools so the preauthorization gate is enforced.

### Other MCP clients

```json
{
  "mcpServers": {
    "bitunix-futures": {
      "url": "https://bitunix-futures-mcp.<your-subdomain>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

## Optional local stdio server

```bash
export BITUNIX_API_KEY="your-key"
export BITUNIX_API_SECRET="your-secret"
npm run build
node dist/index.js
```

stdio mode persists policy at `BITUNIX_POLICY_PATH` (default `~/.config/bitunix-mcp/policy.json`, mode `0600`). Logs go to stderr with secrets redacted.

## Environment variables and secrets

| Name | Where | Description |
| --- | --- | --- |
| `BITUNIX_API_KEY` | Worker secret / stdio env | Futures API key |
| `BITUNIX_API_SECRET` | Worker secret / stdio env | Futures API secret. Never logged or returned by tools. |
| `MCP_AUTH_TOKEN` | Worker secret | Bearer token required for `/mcp` |
| `BITUNIX_BASE_URL` | Worker var / stdio env | Defaults to `https://fapi.bitunix.com` |
| `POLICY_KV` | KV binding | Persists the risk policy JSON |
| `BITUNIX_POLICY_PATH` | stdio only | Local policy file path |

Public market tools work without Bitunix credentials. Account, position, and trade tools require both key and secret.

## Tools

### Read-only

- `bitunix_list_markets`
- `bitunix_scan_futures`
- `bitunix_get_account`
- `bitunix_get_positions`
- `bitunix_get_open_orders`
- `bitunix_get_order_history`
- `bitunix_get_risk_policy`

### Policy

- `bitunix_set_risk_policy`

### Guarded writes

- `bitunix_set_leverage_and_margin_mode`
- `bitunix_place_order`
- `bitunix_place_hedge_pair`
- `bitunix_set_position_tpsl`
- `bitunix_cancel_order`
- `bitunix_close_position`

### Autotrade

- `bitunix_autotrade_status`
- `bitunix_autotrade_configure`
- `bitunix_autotrade_start`
- `bitunix_autotrade_stop`
- `bitunix_autotrade_triggers`
- `bitunix_autotrade_tick`

The autonomous engine stays stopped and in dry-run on boot until `bitunix_autotrade_start`. An explicit live start still requires `mode: "live"` and `confirmLive: true`. Autotrade entries keep the effective reserve floor `max(user floor, hard minimum)`, `ISOLATED` margin, leverage `<= 5`, mandatory stop-loss inside 40% of theoretical liquidation distance, per-symbol cooldowns, and a per-minute order cap (max 12). While running, an extra scalp monitor checks each tracked extra position on its own and closes only the position whose estimated net profit after fees reaches `extraScalpMinNetProfitUsdt` (default `0.10` USDT), then opens one replacement while reserve-floor and liquidation guards still allow it. A separate volatile-trend monitor keeps disjoint high-volume positions (24h volume >= `volatileTrendMinVolume24hUsdt`, default `300000` USDT) open in markets not used by other strategies, with exchange TP/SL around `+0.05` / `-0.001` USDT, and replaces a position after it closes.

On Cloudflare, autotrade config, triggers, event log, order-rate counters, tracked extra scalp positions, tracked volatile-trend positions, tick/monitor locks, and the one-time safe-boot marker are persisted in the `POLICY_KV` namespace (keys prefixed `autotrade:`); without KV the server falls back to in-memory state. Because Workers cannot keep an in-process timer loop alive between requests, a Cron Trigger (`* * * * *` in `wrangler.jsonc`) runs the Worker's `scheduled` handler, which performs one analyze/trigger/plan tick whenever the persisted engine state is `RUNNING` and does nothing while it is `STOPPED`. The same cron invocation also runs the extra scalp monitor and, because cron fires at most once a minute, runs it a second time after `extraScalpMonitorIntervalSec` (default 30) so extra positions are checked about every 30 seconds. It also runs the volatile-trend monitor twice per invocation (about every 30 seconds). Extra scalp state is stored under `autotrade:extra-scalp`, volatile-trend state under `autotrade:volatile-trend`, and stale locks are reclaimed after 45 seconds. On Cloudflare the boot stop happens once per persisted store (the `autotrade:boot` marker), so later isolate cold starts keep an engine that was explicitly started, while a fresh deployment still starts stopped. `/mcp` also rate-limits repeated bearer-auth failures (20 per minute per client IP). `bitunix_autotrade_stop` is the emergency kill switch.

Write tools honor `dryRun`. Quantity is rounded **down** to `basePrecision`; prices are rounded to `quotePrecision`; size is checked against `minTradeVolume`.

## Signing

Private requests send `api-key`, `nonce` (32-character random hex), `timestamp`, `sign`, `language: en-US`, and `Content-Type: application/json`.

1. Sort query keys in ascending ASCII order and concatenate `key + value` with no separators.
2. Compact the JSON body so the signed bytes match the request body.
3. `digest = SHA256(nonce + timestamp + apiKey + queryParams + body)`
4. `sign = SHA256(digest + secretKey)`

## Bitunix endpoints used

Base URL: `https://fapi.bitunix.com`

Public: `trading_pairs`, `tickers`, `depth`, `kline`, `funding_rate/batch`.

Private: account, leverage/margin/position mode, pending positions, place/batch/cancel orders, pending/history orders, flash close, position TP/SL place/modify.

Hedge-mode close grammar on Bitunix is `BUY + CLOSE` for a long and `SELL + CLOSE` for a short, plus `positionId`. Policy `ISOLATED` is translated to Bitunix `ISOLATION`.

## Suggested first session

1. Leave `dryRun: true`.
2. Call `bitunix_list_markets` and `bitunix_scan_futures`.
3. Call `bitunix_get_account` and `bitunix_get_positions`.
4. Simulate `bitunix_place_order` and inspect the returned payload and risk checks.
5. Only after you are satisfied, set `dryRun` to `false`. Enable `preauthorizedTrading` only if a scheduled routine should trade without a fresh confirmation.

## License

MIT. Copyright (c) 2026 gptenv.

## Testing & Code Coverage

Run the full unit and integration test suite with coverage thresholds:

```bash
npm test
npm run test:coverage
```

## GitHub Actions CI/CD

`.github/workflows/ci-deploy.yml` runs automatically on every push or pull request to `main` (and via manual `workflow_dispatch`):

1. **`test` job:** Runs `npm ci`, `npm run typecheck`, `npm run test:coverage` (enforcing line/branch/function coverage thresholds), and `npm run build` (`wrangler deploy --dry-run`).
2. **`deploy` job (on push to `main` or `workflow_dispatch` after `test` passes):** Injects `CLOUDFLARE_KV_NAMESPACE_ID` into `wrangler.jsonc` at deploy time (so no real KV namespace ID or account ID is ever committed to git), deploys the Worker to Cloudflare production, and verifies `GET /health` returns `200` and unauthenticated `POST /mcp` returns `401`.

Configure these **GitHub Repository / Environment (`production`) Secrets** in your repo settings:

- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with Workers Scripts Edit & KV read/write permissions
- `CLOUDFLARE_ACCOUNT_ID` — Your Cloudflare Account ID
- `CLOUDFLARE_KV_NAMESPACE_ID` — The `POLICY_KV` namespace ID created in your Cloudflare account
