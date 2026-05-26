# Deploying ChitChat to Cloudflare + PartyKit (free tier)

Everything you need to ship is already wired. There's exactly **one** OAuth click you have to do yourself; the rest is automated by `scripts/deploy.sh`.

## Prereqs

You need a free Cloudflare account. PartyKit will piggy-back on it. If you don't have one, sign up at <https://dash.cloudflare.com/sign-up>.

## Step 1 — One-time auth

```bash
# Log in to Cloudflare (opens your browser → click Allow)
npx wrangler login

# PartyKit (already logged in for the visileandhirajp account — skip if so)
npx partykit login
```

Verify both:

```bash
npx wrangler whoami       # should show your email
npx partykit whoami       # should show "Logged in as …"
```

## Step 2 — Run the deploy script

```bash
npm run deploy
```

That's it. The script will:

1. Create the `chitchat-db` D1 database if it doesn't exist, and write the live `database_id` into `partykit.json` + `wrangler.toml`.
2. Create the `chitchat-attachments` R2 bucket if it doesn't exist.
3. Apply migrations `0001` → `0007` to both local + remote D1.
4. Push the JWT + VAPID secrets from `.env.deploy.local` to PartyKit (already generated for you).
5. Deploy the PartyKit worker.
6. Build the frontend with `VITE_PARTY_HOST` pointing at your live worker.
7. Print the worker URL + next steps.

Total time: ~60 seconds.

## Step 3 — Connect Cloudflare Pages (one-time)

The script builds `dist/` locally but doesn't push it anywhere. Easiest path:

1. Push your code to GitHub.
2. Open <https://dash.cloudflare.com> → **Pages** → **Create a project** → **Connect to Git**.
3. Pick your GitHub repo and fill in:
   - Framework preset: **None**
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Environment variables: `VITE_PARTY_HOST` = (the value the deploy script printed)
4. Click **Save and Deploy**.

Cloudflare will build + serve your frontend at `<project>.pages.dev`. Every push to `main` auto-deploys from then on.

## Secrets — already generated

`.env.deploy.local` (gitignored) contains:

- `JWT_SECRET` — 32-byte hex random, signs access tokens.
- `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` — ECDSA P-256 keypair for web push.
- `VAPID_SUBJECT` — `mailto:` URL the push services contact about misbehaving subscriptions.

**Edit `VAPID_SUBJECT`** if you want a different contact email, then re-run `npm run deploy`.

## Rotating secrets

- **JWT_SECRET** — safe to rotate any time. Every signed-in user will be silently signed out and prompted to enter the OTP again.
- **VAPID_PRIVATE_KEY** — **don't rotate casually.** Every browser that subscribed under the old public key gets disconnected. They have to manually re-enable notifications.

## Cost

At hobby-scale traffic: **$0/month**. Free tier ceilings:

- Workers: 100k requests/day
- D1: 5 GB storage, 5M reads/day, 100k writes/day (~1 message/sec sustained)
- R2: 10 GB storage, 1M writes/month, 10M reads/month, **zero egress fees**
- Cloudflare Pages: unlimited bandwidth, unlimited requests
- PartyKit Cloud: generous free tier for hobby projects

Past those: Cloudflare Workers Paid is $5/month and lifts the daily request cap + the 10ms-CPU limit per request. You'll feel this if you grow beyond a few hundred active users.
