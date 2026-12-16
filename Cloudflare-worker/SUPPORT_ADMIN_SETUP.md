# Ebadsave App Admin / Support console

The private support console is served by the production Worker at:

`https://ebadsave-vsla-cloudflare.info-ebadsave.workers.dev/support-admin`

Configure a dedicated exactly 6-digit Support PIN as a Cloudflare Worker secret named `SUPPORT_ADMIN_PIN`. Do not put the PIN in `wrangler.toml`, source code, or a public variable.

For a manual setup from the `Cloudflare-worker` directory:

```sh
npx wrangler secret put SUPPORT_ADMIN_PIN --name ebadsave-vsla-cloudflare
```

The GitHub deployment workflows also accept a repository Actions secret named `SUPPORT_ADMIN_PIN` and sync it to the Worker when supplied. The secret is optional for deployment, but the support console will reject sign-in until it is configured.

The PIN session expires after 30 minutes; five incorrect attempts from one IP lock sign-in for 15 minutes. The console lists all groups and creates only PDF exports. Raw exports include member names, savings, loan balances, due dates, overdue days, and phone numbers when the group has shared those phone numbers with Ebadsave Cloud. Aggregated exports contain group totals only. Every PDF page has a diagonal EBADSAVE watermark and a generated-at footer.
