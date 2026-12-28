# Prebay

Local listing helper for Mia. Throwaway photos identify an item, Prebay looks up current eBay asking prices for similar active listings, and the draft stays in this app until the real listing photos are added at home.

Drafts live in Prebay's own data layer (`data/drafts.json` plus photo files). Each draft stores the title, description, current eBay asking-price research, and photo references. Prebay does not create eBay unpublished offers, Inventory API offers, or Seller Hub drafts.

Live publish uses eBay's Trading API `AddFixedPriceItem` call, which creates a live listing. The connected seller account comes from eBay OAuth.

## Run

```bash
npm start
```

Then open http://127.0.0.1:3000 on this machine. The server listens on 0.0.0.0 so a phone on the same network can reach it too.

On iPhone Safari:

1. Use **Take photo** or **Choose from library** for throwaway research photos.
2. Tap **Research this item**.
3. Review the identification, active asking prices, and draft saved in Prebay.
4. Tap **Connect eBay account** and sign in on eBay.
5. At home, open the saved draft and swap in the real listing photos.
6. Tap **Publish**. Prebay uploads the real photos and creates a live eBay listing. If the eBay account is not connected, or listing setup is missing, the draft and real photos stay in Prebay.

## What works without keys

- Photo capture and library pick
- Local identification from a typed name, visible text, or a useful filename
- Draft title, description, and saved drafts that survive refresh
- Real listing photo handoff stored with the draft
- Publish stays in Prebay until the eBay account is connected and listing setup is present

Asking prices stay unavailable until eBay keys are set. Prebay does not invent prices.

## Keys

Enter the client ID, client secret, RuName, category ID, and postal code in **eBay settings** on the Prebay page. Saved values stay in `data/app-settings.json`. You can still copy `.env.example` to `.env` or export the variables before `npm start`. A value saved in the app is used before the matching environment variable.

Browse API application keys, also used to start eBay sign-in:

- `EBAY_CLIENT_ID`
- `EBAY_CLIENT_SECRET`
- `EBAY_MARKETPLACE_ID` (defaults to `EBAY_AU`)
- `EBAY_ENV` (`production` or `sandbox`)

eBay sign-in also needs:

- `EBAY_RUNAME` — the RuName from the eBay developer account. eBay uses this value as `redirect_uri`.
- RuName accept URL: `http://127.0.0.1:3000/auth/ebay/callback`
- RuName decline URL: `http://127.0.0.1:3000/auth/ebay/declined`

After those values are set, connect the seller account in the app. Prebay stores the OAuth session in `data/ebay-oauth.json`.

Listing setup for a live listing:

- `EBAY_CATEGORY_ID`
- `EBAY_POSTAL_CODE`

Optional vision keys for photo identification:

- `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `ANTHROPIC_API_KEY`

Pasted `EBAY_USER_TOKEN` or `EBAY_REFRESH_TOKEN` still work if they are already available. The in-app Connect eBay account flow is the normal path.

Drafts live in Prebay. Live publish uses eBay only when a seller account is connected and listing setup is present.

## API

- Page: `/`
- Health: `/api/health`
- Hello: `/api/hello?name=Mia`
- Status: `/api/status`
- Start eBay sign-in: `GET /api/ebay/connect`
- eBay OAuth accept: `GET /auth/ebay/callback`
- eBay OAuth decline: `GET /auth/ebay/declined`
- Disconnect eBay: `POST /api/ebay/disconnect`
- Research: `POST /api/research`
- Drafts: `GET /api/drafts`
- Publish a live listing: `POST /api/drafts/:id/publish`
