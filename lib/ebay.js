const {
  ebayApiRoot,
  ebayMediaRoot,
  marketplaceId,
  marketplaceMeta,
  hasBrowseKeys,
  hasSellerToken,
  hasSellerPublishConfig,
  present,
  setting,
} = require("./config");
const { getConnectedAccessToken } = require("./oauth");

let cachedAppToken = null;
let cachedUserToken = null;

function basicAuth() {
  const raw = `${setting("EBAY_CLIENT_ID")}:${setting("EBAY_CLIENT_SECRET")}`;
  return Buffer.from(raw).toString("base64");
}

async function mintToken(body) {
  const res = await fetch(`${ebayApiRoot()}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth()}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const err = new Error(json.error_description || json.error || "eBay token request failed");
    err.status = 502;
    throw err;
  }
  return {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 7200) * 1000 - 60000,
  };
}

async function getAppToken() {
  if (!hasBrowseKeys()) {
    const err = new Error("eBay application keys are not set");
    err.status = 400;
    throw err;
  }
  if (cachedAppToken && cachedAppToken.expiresAt > Date.now()) return cachedAppToken.token;
  cachedAppToken = await mintToken(
    "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope")
  );
  return cachedAppToken.token;
}

async function getUserToken() {
  const connected = await getConnectedAccessToken();
  if (connected) return connected;
  if (present("EBAY_USER_TOKEN")) return setting("EBAY_USER_TOKEN");
  if (!present("EBAY_REFRESH_TOKEN") || !hasBrowseKeys()) {
    const err = new Error("eBay seller credentials are not set");
    err.status = 400;
    throw err;
  }
  if (cachedUserToken && cachedUserToken.expiresAt > Date.now()) return cachedUserToken.token;
  cachedUserToken = await mintToken(
    "grant_type=refresh_token&refresh_token=" +
      encodeURIComponent(setting("EBAY_REFRESH_TOKEN")) +
      "&scope=" +
      encodeURIComponent(
        "https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory"
      )
  );
  return cachedUserToken.token;
}

function browseHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "X-EBAY-C-MARKETPLACE-ID": marketplaceId(),
    Accept: "application/json",
  };
}

function askingPriceFromSummary(item) {
  const price = item.price || item.currentBidPrice;
  if (!price || price.value == null) return null;
  const value = Number(price.value);
  if (!Number.isFinite(value) || value <= 0) return null;
  return {
    value: value.toFixed(2),
    currency: price.currency || marketplaceMeta().currency,
  };
}

function comparableFromSummary(item) {
  const askingPrice = askingPriceFromSummary(item);
  if (!askingPrice) return null;
  return {
    itemId: item.itemId || item.legacyItemId || "",
    title: item.title || "Active listing",
    askingPrice,
    condition: item.condition || "",
    itemWebUrl: item.itemWebUrl || "",
    imageUrl: item.image?.imageUrl || "",
    buyingOptions: item.buyingOptions || [],
  };
}

function uniqueComparables(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const comparable = comparableFromSummary(item);
    if (!comparable) continue;
    const key = comparable.itemId || `${comparable.title}|${comparable.askingPrice.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(comparable);
  }
  return out;
}

async function searchActiveByKeyword(query, limit = 12) {
  const token = await getAppToken();
  const url = new URL(`${ebayApiRoot()}/buy/browse/v1/item_summary/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("filter", "buyingOptions:{FIXED_PRICE}");
  const res = await fetch(url, { headers: browseHeaders(token) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.errors?.[0]?.message || "eBay keyword search failed");
    err.status = 502;
    throw err;
  }
  return uniqueComparables(json.itemSummaries || []);
}

async function searchActiveByImage(photo, limit = 12) {
  const token = await getAppToken();
  const url = new URL(`${ebayApiRoot()}/buy/browse/v1/item_summary/search_by_image`);
  url.searchParams.set("limit", String(limit));
  const res = await fetch(url, {
    method: "POST",
    headers: {
      ...browseHeaders(token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ image: photo.data.toString("base64") }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.errors?.[0]?.message || "eBay image search failed");
    err.status = 502;
    throw err;
  }
  return uniqueComparables(json.itemSummaries || []);
}

function medianAskingPrice(comparables) {
  const values = comparables
    .map((item) => Number(item.askingPrice?.value))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (!values.length) return null;
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  return {
    value: median.toFixed(2),
    currency: comparables[0].askingPrice.currency || marketplaceMeta().currency,
  };
}

async function lookupActiveAskingPrices({ query, photo }) {
  if (!hasBrowseKeys()) {
    return {
      status: "unavailable",
      message: "Asking prices unavailable until eBay keys are set.",
      query: query || "",
      comparables: [],
      suggestedPrice: null,
    };
  }

  const collected = [];
  const errors = [];
  const searches = [];

  if (photo) {
    searches.push(
      searchActiveByImage(photo).then(
        (items) => collected.push(...items),
        (err) => errors.push(err.message)
      )
    );
  }

  if (query) {
    searches.push(
      searchActiveByKeyword(query).then(
        (items) => collected.push(...items),
        (err) => errors.push(err.message)
      )
    );
  }

  await Promise.all(searches);

  const seen = new Set();
  const comparables = [];
  for (const item of collected) {
    const key = item.itemId || `${item.title}|${item.askingPrice.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    comparables.push(item);
    if (comparables.length >= 12) break;
  }

  if (!comparables.length) {
    return {
      status: errors.length ? "error" : "empty",
      message: errors.length
        ? `Could not load active asking prices: ${errors[0]}`
        : "No similar active listings with asking prices were found.",
      query: query || "",
      comparables: [],
      suggestedPrice: null,
    };
  }

  return {
    status: "ok",
    message: "Active asking prices from current eBay listings.",
    query: query || "",
    comparables,
    suggestedPrice: medianAskingPrice(comparables),
  };
}

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function uploadListingImage(photo, userToken) {
  const form = new FormData();
  const blob = new Blob([photo.data], { type: photo.contentType || "image/jpeg" });
  form.append("image", blob, photo.filename || "listing.jpg");
  const res = await fetch(`${ebayMediaRoot()}/commerce/media/v1_beta/image/create_image_from_file`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${userToken}`,
    },
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.imageUrl) {
    const err = new Error(json.errors?.[0]?.message || "Could not upload a listing photo to eBay");
    err.status = 502;
    throw err;
  }
  return json.imageUrl;
}

function isOAuthUserToken(userToken) {
  return String(userToken || "").startsWith("v^");
}

function listingXml({ draft, pictureUrls, userToken }) {
  const meta = marketplaceMeta();
  const country = process.env.EBAY_COUNTRY || meta.country;
  const currency = draft.askingPrice?.currency || process.env.EBAY_CURRENCY || meta.currency;
  const shippingService = process.env.EBAY_SHIPPING_SERVICE || meta.shipping;
  const shippingCost = process.env.EBAY_SHIPPING_COST || "10.00";
  const returns = process.env.EBAY_RETURNS || "ReturnsNotAccepted";
  const conditionId = process.env.EBAY_CONDITION_ID || "3000";
  const dispatch = process.env.EBAY_DISPATCH_DAYS || "3";
  const pictures = pictureUrls.map((url) => `      <PictureURL>${xmlEscape(url)}</PictureURL>`).join("\n");
  const credentials = isOAuthUserToken(userToken)
    ? ""
    : `  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(userToken)}</eBayAuthToken>
  </RequesterCredentials>
`;

  return `<?xml version="1.0" encoding="utf-8"?>
<AddFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
${credentials}  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  <Item>
    <Title>${xmlEscape(draft.title)}</Title>
    <Description>${xmlEscape(draft.description)}</Description>
    <PrimaryCategory>
      <CategoryID>${xmlEscape(setting("EBAY_CATEGORY_ID"))}</CategoryID>
    </PrimaryCategory>
    <StartPrice>${xmlEscape(draft.askingPrice.value)}</StartPrice>
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <Country>${xmlEscape(country)}</Country>
    <Currency>${xmlEscape(currency)}</Currency>
    <DispatchTimeMax>${xmlEscape(dispatch)}</DispatchTimeMax>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <PictureDetails>
${pictures}
    </PictureDetails>
    <PostalCode>${xmlEscape(setting("EBAY_POSTAL_CODE"))}</PostalCode>
    <Quantity>1</Quantity>
    <ConditionID>${xmlEscape(conditionId)}</ConditionID>
    <ReturnPolicy>
      <ReturnsAcceptedOption>${xmlEscape(returns)}</ReturnsAcceptedOption>
    </ReturnPolicy>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>${xmlEscape(shippingService)}</ShippingService>
        <ShippingServiceCost>${xmlEscape(shippingCost)}</ShippingServiceCost>
      </ShippingServiceOptions>
    </ShippingDetails>
    <Site>${xmlEscape(meta.site)}</Site>
  </Item>
</AddFixedPriceItemRequest>`;
}

function xmlTag(xml, tag) {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match ? match[1] : "";
}

async function publishLiveListing(draft, photos) {
  if (!photos.length) {
    const err = new Error("Add the real listing photos before publishing.");
    err.status = 400;
    throw err;
  }

  if (!hasSellerToken()) {
    return {
      status: "waiting_for_keys",
      message: "eBay publish is waiting for the eBay account to be connected. The draft and real photos stay in Prebay.",
      listingId: null,
      listingUrl: null,
    };
  }

  if (!hasSellerPublishConfig()) {
    return {
      status: "waiting_for_keys",
      message:
        "eBay publish is waiting on listing setup. Connect the eBay account, and add the category ID and postal code in eBay settings.",
      listingId: null,
      listingUrl: null,
    };
  }

  if (!draft.askingPrice?.value) {
    const err = new Error("Set an asking price on the draft before publishing.");
    err.status = 400;
    throw err;
  }

  const userToken = await getUserToken();
  const pictureUrls = [];
  for (const photo of photos.slice(0, 12)) {
    pictureUrls.push(await uploadListingImage(photo, userToken));
  }

  const meta = marketplaceMeta();
  const res = await fetch(`${ebayApiRoot()}/ws/api.dll`, {
    method: "POST",
    headers: {
      "Content-Type": "text/xml",
      "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
      "X-EBAY-API-CALL-NAME": "AddFixedPriceItem",
      "X-EBAY-API-SITEID": meta.siteId,
      "X-EBAY-API-IAF-TOKEN": userToken,
    },
    body: listingXml({ draft, pictureUrls, userToken }),
  });
  const xml = await res.text();
  const ack = xmlTag(xml, "Ack");
  const itemId = xmlTag(xml, "ItemID");
  if (!res.ok || (ack !== "Success" && ack !== "Warning") || !itemId) {
    const short = xmlTag(xml, "LongMessage") || xmlTag(xml, "ShortMessage") || "eBay did not publish the listing.";
    const err = new Error(short);
    err.status = 502;
    throw err;
  }

  const host = marketplaceId() === "EBAY_AU" ? "www.ebay.com.au" : "www.ebay.com";
  return {
    status: "published",
    message: "Live listing published on eBay.",
    listingId: itemId,
    listingUrl: `https://${host}/itm/${itemId}`,
  };
}

function clearEbayTokenCache() {
  cachedAppToken = null;
  cachedUserToken = null;
}

module.exports = {
  clearEbayTokenCache,
  listingXml,
  lookupActiveAskingPrices,
  medianAskingPrice,
  publishLiveListing,
  uniqueComparables,
};
