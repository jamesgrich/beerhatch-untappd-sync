import axios from "axios";
import nodemailer from "nodemailer";
import { readFileSync, writeFileSync } from "fs";

const STATE_FILE = "public/sync-state.json";

const runStart = Date.now();
const utEmail = process.env.UT_EMAIL;
const utToken = process.env.UT_TOKEN;
const shopifyToken = process.env.SHOPIFY_TOKEN;
const gmailUser = process.env.GMAIL_USER;
const gmailPass = process.env.GMAIL_PASS;
const ALERT_EMAIL = "jamesrichardson15@gmail.com"; // ops alerts go to James, not Saul — this is diagnostic, not customer-facing
const tokenBuffer = Buffer.from(`${utEmail}:${utToken}`).toString("base64");
const shopifyBase = "https://beerhatch-com.myshopify.com/admin/api/2024-04";
const menuIds = [
  { id: "112250", label: "Can" },
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const shopifyHeaders = {
  "X-Shopify-Access-Token": shopifyToken,
  "Content-Type": "application/json",
};

const extractError = (err) => {
  const body = err.response?.data;
  if (body?.errors) return JSON.stringify(body.errors);
  if (body?.error) return body.error;
  return err.message || "Unknown error";
};

// The sync now runs every 5 min — this catches the two ways that cadence could
// start "falling over itself": a run taking long enough to risk backing up the
// queue behind it, or a spike in write failures (often a rate-limit symptom of
// running too often). Never throws — an alert failing shouldn't fail the sync.
const sendAlert = async (subject, message) => {
  if (!gmailUser || !gmailPass) {
    console.log(`Warning: GMAIL_USER/GMAIL_PASS not set — skipping alert: ${subject}`);
    return;
  }
  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: gmailUser, pass: gmailPass },
    });
    await transporter.sendMail({
      from: `Beer Hatch Sync <${gmailUser}>`,
      to: ALERT_EMAIL,
      subject: `Beer Hatch Sync — ${subject}`,
      text: message,
    });
    console.log(`Alert sent: ${subject}`);
  } catch (err) {
    console.log(`Warning: could not send alert email: ${err.message}`);
  }
};

// A single connection-level blip here (seen for real: ETIMEDOUT/ENETUNREACH
// from the GitHub runner) previously fell straight through to the catalog
// mapping's catch block, leaving skuMap empty for the whole run — the direct
// cause of the 2026-09-24 06:15 UTC incident. Retrying a couple of times
// absorbs a brief network hiccup before it ever gets that far; the empty-map
// abort further down is the backstop if the fetch is genuinely still down.
const fetchWithRetry = async (url, attempts = 3) => {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await axios.get(url, { headers: shopifyHeaders });
    } catch (err) {
      if (i === attempts) throw err;
      console.log(`Catalog fetch attempt ${i}/${attempts} failed (${extractError(err)}), retrying...`);
      await sleep(2000 * i);
    }
  }
};

// Shopify caps a single products.json response at 250 items; walk the
// Link header's cursor-based pagination to fetch the entire catalog.
const fetchAllProducts = async (fields) => {
  const all = [];
  let url = `${shopifyBase}/products.json?limit=250&fields=${fields}`;
  while (url) {
    const res = await fetchWithRetry(url);
    all.push(...(res.data.products || []));
    const link = res.headers["link"];
    const match = link && link.match(/<([^>]+)>;\s*rel="next"/);
    url = match ? match[1] : null;
    if (url) await sleep(500);
  }
  return all;
};

const BEER_CATEGORY_GID = "gid://shopify/TaxonomyCategory/fb-1-1-1";

const setProductCategory = async (productId) => {
  try {
    await axios.post(
      `${shopifyBase}/graphql.json`,
      {
        query: `mutation($id: ID!) {
          productUpdate(input: { id: $id, category: "${BEER_CATEGORY_GID}" }) {
            userErrors { field message }
          }
        }`,
        variables: { id: `gid://shopify/Product/${productId}` },
      },
      { headers: shopifyHeaders }
    );
  } catch (err) {
    console.log(`Warning: could not set category for ${productId}: ${extractError(err)}`);
  }
};

// Only the fields we actually diff against — if none of these differ from what
// Shopify already has, the item hasn't meaningfully changed on Untappd and every
// downstream write (product PUT, variant PUT, category, metafields) can be skipped.
// Tags are compared order-independently: Shopify alphabetizes them on save, so a
// raw string comparison against our fixed generation order always mismatched.
const normalizeTags = (tags) => (tags || "").split(",").map(t => t.trim()).filter(Boolean).sort().join(",");

// Shopify decodes HTML entities in body_html on save (&amp; -> &, etc.) — Untappd's
// raw descriptions contain literal &amp;, so generate the already-decoded form to
// match what actually ends up stored, same as the <br> normalization above.
const decodeHtmlEntities = (str) => (str || "")
  .replace(/&amp;/g, "&")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&quot;/g, "\"")
  .replace(/&#0?39;|&apos;/g, "'");

// body_html is compared with entities decoded on BOTH sides (not changing what's
// sent, only what's compared) — whichever raw form either side happens to use,
// decoding both always converges correctly.
const needsUpdate = (current, next) => (
  current.title !== next.title ||
  decodeHtmlEntities(current.body_html) !== decodeHtmlEntities(next.body_html) ||
  current.vendor !== next.vendor ||
  normalizeTags(current.tags) !== normalizeTags(next.tags) ||
  current.option1 !== next.option1 ||
  current.barcode !== next.barcode ||
  (next.price !== undefined && Number(current.price || 0).toFixed(2) !== Number(next.price).toFixed(2)) ||
  current.status !== "active" || // reactivate if this item was previously archived
  next.needsImage
);

const setProductMetafields = async (productId, metafields) => {
  try {
    await axios.post(
      `${shopifyBase}/graphql.json`,
      {
        query: `mutation($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            userErrors { field message }
          }
        }`,
        variables: {
          metafields: metafields.map(m => ({ ...m, ownerId: `gid://shopify/Product/${productId}` })),
        },
      },
      { headers: shopifyHeaders }
    );
  } catch (err) {
    console.log(`Warning: could not set metafields for ${productId}: ${extractError(err)}`);
  }
};

// The link between a Shopify variant and its Untappd item lives in a variant
// metafield (untappd.item_id), NOT the SKU — Saul uses SKUs for stock, so the
// sync must never rewrite them (previously a re-added beer's new Untappd ID
// overwrote its SKU, and any manual fix got overwritten again on the next run).
// Variants synced before this change have no metafield yet; for those the
// legacy UT-<id> SKU is used as a fallback and the metafield is backfilled.
const LINK_NAMESPACE = "untappd";
const LINK_KEY = "item_id";

// variantId (string) → "UT-<untappd id>", for every variant carrying a link
// metafield. Throws on any failure: carrying on without it would make every
// variant whose SKU Saul has changed look unlinked → "missing from the menu"
// → archived, so a failed fetch must stop the run instead.
const fetchVariantLinks = async () => {
  const links = new Map();
  let cursor = null;
  do {
    const res = await axios.post(
      `${shopifyBase}/graphql.json`,
      {
        query: `query($cursor: String) {
          productVariants(first: 250, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { legacyResourceId metafield(namespace: "${LINK_NAMESPACE}", key: "${LINK_KEY}") { value } }
          }
        }`,
        variables: { cursor },
      },
      { headers: shopifyHeaders }
    );
    if (res.data.errors) throw new Error(`GraphQL: ${JSON.stringify(res.data.errors)}`);
    const page = res.data.data.productVariants;
    for (const node of page.nodes) {
      const value = node.metafield?.value?.trim();
      if (value) links.set(String(node.legacyResourceId), `UT-${value}`);
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (cursor) await sleep(500);
  } while (cursor);
  return links;
};

const setVariantLink = async (variantId, untappdId) => {
  try {
    const res = await axios.post(
      `${shopifyBase}/graphql.json`,
      {
        query: `mutation($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            userErrors { field message }
          }
        }`,
        variables: {
          metafields: [{
            ownerId: `gid://shopify/ProductVariant/${variantId}`,
            namespace: LINK_NAMESPACE,
            key: LINK_KEY,
            type: "single_line_text_field",
            value: String(untappdId),
          }],
        },
      },
      { headers: shopifyHeaders }
    );
    const errors = res.data.errors || res.data.data?.metafieldsSet?.userErrors || [];
    if (errors.length) throw new Error(JSON.stringify(errors));
    return true;
  } catch (err) {
    console.log(`Warning: could not set Untappd link on variant ${variantId}: ${extractError(err)}`);
    return false;
  }
};

// --- MAP EXISTING CATALOG ---
console.log("Mapping existing catalog...");
// Keyed by Untappd link ("UT-<item id>"), not by SKU — see fetchVariantLinks.
const skuMap = new Map(); // "UT-<id>" → { productId, variantId, hasImage, linked, ... }
const titleMap = new Map(); // normalized title → { productId, hasImage, variants: [{variantId, sku, linkKey, option1}] }
const exportPatches = new Map(); // productId → fresh {id,title,hasImage} for anything created/updated this run
const seenSkus = new Set(); // every UT-<id> SKU actually present on this run's Untappd menu

// Missing-streak state, persisted across runs — a beer needs to be missing from
// Untappd's menu on 2 consecutive runs before we archive it, so one transient
// Untappd glitch can't accidentally hide something still actually on tap.
let missState = {};
try {
  missState = JSON.parse(readFileSync(STATE_FILE, "utf8"));
} catch {
  // No state file yet, or unreadable — start fresh
}

let allProducts = [];
const legacyKeyCounts = new Map(); // "UT-<id>" → how many unlinked variants carry it as their SKU
try {
  allProducts = await fetchAllProducts("id,title,body_html,vendor,tags,variants,images,status");
  const variantLinks = await fetchVariantLinks();
  // A linked variant's key comes from its metafield; an unlinked one falls
  // back to a legacy UT-<id> SKU. Any other SKU is Saul's own and is ignored.
  // Only an exact UT-<digits> SKU counts — a hand-made SKU like UT-123-2 on an
  // extra size must never be mistaken for a (missing) Untappd item.
  const linkKeyFor = (v) => variantLinks.get(String(v.id))
    || (v.sku && /^UT-\d+$/.test(v.sku.trim()) ? v.sku.trim() : null);
  for (const prod of allProducts) {
    const hasImage = (prod.images || []).length > 0;
    const productFields = {
      title: prod.title,
      body_html: prod.body_html || "",
      vendor: prod.vendor || "",
      tags: prod.tags || "",
      status: prod.status || "active",
    };
    titleMap.set(prod.title.trim().toLowerCase(), {
      productId: prod.id,
      hasImage,
      ...productFields,
      variants: (prod.variants || []).map(v => ({
        variantId: v.id, sku: v.sku, linkKey: linkKeyFor(v), option1: v.option1, price: v.price, barcode: v.barcode || "",
      })),
    });
    for (const variant of (prod.variants || [])) {
      const key = linkKeyFor(variant);
      if (!key) continue;
      const linked = variantLinks.has(String(variant.id));
      if (!linked) legacyKeyCounts.set(key, (legacyKeyCounts.get(key) || 0) + 1);
      // A real link always beats a SKU fallback for the same key (e.g. a manual
      // size whose UT- SKU was copied from the synced one).
      if (skuMap.get(key)?.linked && !linked) continue;
      skuMap.set(key, {
        productId: prod.id,
        variantId: variant.id,
        hasImage,
        linked,
        ...productFields,
        option1: variant.option1,
        price: variant.price,
        barcode: variant.barcode || "",
      });
    }
  }
  console.log(`Mapped ${skuMap.size} existing variants across ${titleMap.size} products (${variantLinks.size} linked by Untappd ID).`);
} catch (err) {
  console.log(`Warning mapping catalog: ${extractError(err)}`);
}

// A store this size should never legitimately have zero existing products
// mapped — if we get here with an empty map, the catalog fetch above failed
// (network error, rate limit, etc.) and was merely logged as a warning, not
// treated as fatal. Continuing would make every Untappd item look "new" and
// create a duplicate product for the entire menu (this happened for real on
// 2026-09-24 06:15 UTC — 161 duplicates from one transient ETIMEDOUT). Abort
// outright rather than risk that; the next run 5 minutes later tries again.
if (skuMap.size === 0) {
  console.log("Aborting — mapped 0 existing products, so the catalog fetch above almost certainly failed. Refusing to process the Untappd menu against what looks like an empty catalog.");
  await sendAlert(
    "Catalog fetch failed — sync aborted to prevent duplicates",
    "This run mapped 0 existing Shopify products, which almost certainly means the catalog fetch itself failed (check the Action log for the underlying error, e.g. a network timeout). Rather than treat every Untappd item as brand new and create a duplicate for the entire menu, this run did nothing further and made no changes. It will retry automatically in a few minutes."
  );
  process.exit(0);
}

// Backfill the Untappd link on products that aren't on the menu right now
// (mostly archived ones), from their legacy UT-<id> SKU — on-menu products get
// it in the update pass below. Without this, an archived product whose SKU Saul
// changes would only be found again by exact title when it returns, and a
// renamed beer would then be created as a duplicate. Skips any UT- SKU shared
// by more than one variant (can't tell which is the real one), and caps the
// writes per run so the one-off backlog never hits Shopify's rate limit.
let backfilled = 0;
for (const [key, entry] of skuMap) {
  if (backfilled >= 60) break;
  if (entry.linked || legacyKeyCounts.get(key) !== 1) continue;
  if (await setVariantLink(entry.variantId, key.slice(3))) {
    entry.linked = true;
    backfilled++;
  }
}
if (backfilled) console.log(`Backfilled Untappd link on ${backfilled} off-menu product(s).`);

const summary = {
  total_items_checked: 0,
  new_beers_added: 0,
  existing_beers_updated: 0,
  unchanged_items: 0,
  archived_items: 0,
  failed_items: 0,
};

// --- PROCESS MENUS ---
for (const menu of menuIds) {
  console.log(`Fetching Untappd menu ${menu.id} (${menu.label})...`);
  let utfbResponse;
  try {
    utfbResponse = await axios.get(
      `https://business.untappd.com/api/v1/menus/${menu.id}?full=true`,
      { headers: { "Authorization": `Basic ${tokenBuffer}` } }
    );
  } catch (err) {
    console.log(`Failed to fetch menu ${menu.id}: ${extractError(err)}`);
    continue;
  }

  const sections = utfbResponse.data.menu?.sections || [];

  for (const item of sections.flatMap(s => s.items || [])) {
    summary.total_items_checked++;
    const expectedSku = `UT-${item.id}`;
    seenSkus.add(expectedSku);
    const brewery = (item.brewery_name || item.brewery || "Unknown Brewery").trim();
    const beerName = (item.name || "Unknown Beer").trim();
    const formattedTitle = `${brewery} — ${beerName}`;
    const rating = parseFloat(item.rating) || 0;
    // NOT entity-decoded here — a raw "&" apparently doesn't stick when sent to
    // Shopify's API (unconfirmed why; possibly rejected/ignored as invalid HTML),
    // so keep sending &amp; exactly as this has always worked. Entities are only
    // decoded for the diff *comparison* below, not for what actually gets written.
    const bodyHtml = [
      `<strong>Style:</strong> ${item.style || "Beer"}`,
      `<strong>ABV:</strong> ${item.abv || 0}%`,
      rating >= 3 ? `<strong>Untappd Rating:</strong> ${rating.toFixed(2)} ⭐` : "",
      item.description || "",
    ].filter(Boolean).join("<br><br>"); // Shopify strips the self-closing slash on <br/> on save — confirmed via live data

    const container = (item.containers || [])[0];
    const sizeOptionValue = container?.container_size?.name || menu.label;
    const variantPrice = container?.price ? String(container.price) : undefined;

    const tagParts = [
      `Style: ${item.style || "Beer"}`,
      `ABV: ${item.abv || 0}%`,
    ];
    if (item.ibu && item.ibu !== "0.0") tagParts.push(`IBU: ${item.ibu}`);
    if (item.calories) tagParts.push(`Calories: ${item.calories}`);
    if (rating >= 3) tagParts.push(`Untappd Rating: ${Math.floor(rating)}`);
    const tags = tagParts.join(", ");

    const metafields = [
      { namespace: "custom", key: "abv", type: "number_decimal", value: String(parseFloat(item.abv) || 0) },
      { namespace: "custom", key: "style", type: "single_line_text_field", value: item.style || "Beer" },
    ];
    if (item.ibu && item.ibu !== "0.0") {
      metafields.push({ namespace: "custom", key: "ibu", type: "number_decimal", value: String(parseFloat(item.ibu)) });
    }
    if (item.calories) {
      metafields.push({ namespace: "custom", key: "calories", type: "number_integer", value: String(Math.round(item.calories)) });
    }
    if (rating >= 3) {
      metafields.push({ namespace: "custom", key: "untappd_rating", type: "number_integer", value: String(Math.floor(rating)) });
    }

    const labelImage = item.label_image_hd || item.label_image || null;

    if (skuMap.has(expectedSku)) {
      // --- UPDATE existing variant ---
      const cached = skuMap.get(expectedSku);
      const { productId, variantId, hasImage } = cached;

      // Backfill the Untappd link on variants still matched only by their
      // legacy UT- SKU, so Saul can change that SKU without breaking the link.
      if (!cached.linked && await setVariantLink(variantId, item.id)) {
        cached.linked = true;
        console.log(`Linked: ${formattedTitle} → Untappd ID ${item.id}`);
      }

      if (!needsUpdate(cached, {
        title: formattedTitle, body_html: bodyHtml, vendor: brewery, tags,
        option1: sizeOptionValue, barcode: item.upc || "", price: variantPrice,
        needsImage: !!(labelImage && !hasImage),
      })) {
        summary.unchanged_items++;
        continue;
      }

      try {
        const productPayload = {
          product: {
            id: productId,
            title: formattedTitle,
            body_html: bodyHtml,
            vendor: brewery,
            tags,
            status: "active", // reactivate if this was archived (item back on Untappd's menu)
            options: [{ name: "Size" }],
          },
        };
        if (labelImage && !hasImage) {
          productPayload.product.images = [{ src: labelImage }];
        }

        await axios.put(
          `${shopifyBase}/products/${productId}.json`,
          productPayload,
          { headers: shopifyHeaders }
        );

        await sleep(300);

        const variantPayload = {
          variant: {
            id: variantId,
            barcode: item.upc || "",
            option1: sizeOptionValue,
          },
        };
        if (variantPrice !== undefined) variantPayload.variant.price = variantPrice;

        await axios.put(
          `${shopifyBase}/variants/${variantId}.json`,
          variantPayload,
          { headers: shopifyHeaders }
        );

        await setProductMetafields(productId, metafields);
        summary.existing_beers_updated++;
        exportPatches.set(productId, { id: productId, title: formattedTitle, hasImage: hasImage || !!labelImage });
        console.log(`Updated: ${formattedTitle} | Size: ${sizeOptionValue}${variantPrice ? ` | £${variantPrice}` : ""}`);
      } catch (err) {
        summary.failed_items++;
        console.log(`Failed update for ${formattedTitle}: ${extractError(err)}`);
      }
    } else if (titleMap.has(formattedTitle.trim().toLowerCase())) {
      // --- RETARGET existing product by title (Untappd re-issued a new item ID, e.g. after OOS delete/re-add) ---
      // Always writes: the Untappd link itself is stale here (that's why we
      // matched by title instead), so there's no "unchanged" case to diff
      // against. Only the link moves to the new ID — the SKU is left alone.
      const { productId, hasImage, variants } = titleMap.get(formattedTitle.trim().toLowerCase());
      // Prefer the variant that was linked to Untappd before, so a size Saul
      // added by hand is never taken over.
      const existingVariant = variants.find(v => v.linkKey)
        || variants.find(v => v.option1 === sizeOptionValue)
        || variants[0];
      try {
        const productPayload = {
          product: {
            id: productId,
            title: formattedTitle,
            body_html: bodyHtml,
            vendor: brewery,
            tags,
            status: "active", // reactivate if this was archived (item back on Untappd's menu)
            options: [{ name: "Size" }],
          },
        };
        if (labelImage && !hasImage) {
          productPayload.product.images = [{ src: labelImage }];
        }

        await axios.put(
          `${shopifyBase}/products/${productId}.json`,
          productPayload,
          { headers: shopifyHeaders }
        );

        await sleep(300);

        const variantPayload = {
          variant: {
            id: existingVariant.variantId,
            barcode: item.upc || "",
            option1: sizeOptionValue,
          },
        };
        if (variantPrice !== undefined) variantPayload.variant.price = variantPrice;

        await axios.put(
          `${shopifyBase}/variants/${existingVariant.variantId}.json`,
          variantPayload,
          { headers: shopifyHeaders }
        );

        await setProductMetafields(productId, metafields);
        const linked = await setVariantLink(existingVariant.variantId, item.id);
        summary.existing_beers_updated++;
        // Drop the stale key so the archive pass below doesn't count this
        // product as "missing" under its old Untappd ID.
        if (skuMap.get(existingVariant.linkKey)?.variantId === existingVariant.variantId) {
          skuMap.delete(existingVariant.linkKey);
        }
        skuMap.set(expectedSku, { productId, variantId: existingVariant.variantId, hasImage, linked });
        exportPatches.set(productId, { id: productId, title: formattedTitle, hasImage: hasImage || !!labelImage });
        console.log(`Retargeted: ${formattedTitle} | Size: ${sizeOptionValue} | Untappd ID ${existingVariant.linkKey || "(none)"} → ${expectedSku} | SKU ${existingVariant.sku || "(none)"} unchanged`);
      } catch (err) {
        summary.failed_items++;
        console.log(`Failed retarget for ${formattedTitle}: ${extractError(err)}`);
      }
    } else {
      // --- CREATE new product ---
      try {
        const newVariant = {
          sku: expectedSku, // starting SKU only — Saul can change it; the link is the metafield
          barcode: item.upc || "",
          inventory_management: "shopify",
          option1: sizeOptionValue,
        };
        if (variantPrice !== undefined) newVariant.price = variantPrice;

        const createPayload = {
          product: {
            title: formattedTitle,
            body_html: bodyHtml,
            vendor: brewery,
            product_type: "Beer",
            tags,
            status: "active",
            published_scope: "global",
            options: [{ name: "Size" }],
            variants: [newVariant],
          },
        };
        if (labelImage) {
          createPayload.product.images = [{ src: labelImage }];
        }

        const res = await axios.post(
          `${shopifyBase}/products.json`,
          createPayload,
          { headers: shopifyHeaders }
        );

        const newProductId = res.data.product.id;
        const newVariantId = res.data.product.variants[0].id;
        await setProductCategory(newProductId);
        await setProductMetafields(newProductId, metafields);
        const linked = await setVariantLink(newVariantId, item.id);
        summary.new_beers_added++;
        exportPatches.set(newProductId, { id: newProductId, title: formattedTitle, hasImage: !!labelImage });
        console.log(`Created: ${formattedTitle} | Size: ${sizeOptionValue}${variantPrice ? ` | £${variantPrice}` : ""}`);

        skuMap.set(expectedSku, {
          productId: newProductId,
          variantId: newVariantId,
          hasImage: !!labelImage,
          linked,
        });
        titleMap.set(formattedTitle.trim().toLowerCase(), {
          productId: newProductId,
          hasImage: !!labelImage,
          variants: [{ variantId: newVariantId, sku: expectedSku, linkKey: expectedSku, option1: sizeOptionValue }],
        });
      } catch (err) {
        summary.failed_items++;
        console.log(`Failed creation for ${formattedTitle}: ${extractError(err)}`);
      }
    }

    await sleep(500);
  }
}

// --- ARCHIVE ITEMS NO LONGER ON UNTAPPD'S MENU ---
// Guard against a partial/bad Untappd fetch: not just "zero items" (the old guard),
// but any implausible DROP from the recent baseline menu size. Observed live: menu
// size alternated between ~331 and ~169 depending on which external scheduler
// triggered the run (likely a caching/routing quirk on Untappd's or a CDN's side,
// cause unconfirmed) — a plain ">0" check would have sailed straight through that
// and, without the separate 2-miss buffer catching it by luck, could have archived
// ~162 real, currently-listed beers. A run whose count is well below the recent
// baseline gets treated the same as a total failure: skip archival, don't touch
// miss-state, and alert — because "fewer than expected" is exactly as untrustworthy
// as "zero", just less obviously so.
const menuBaseline = missState.__menuBaseline || 0;
const menuSizeImplausible = menuBaseline > 0 && summary.total_items_checked < menuBaseline * 0.8;

if (summary.total_items_checked > 0 && !menuSizeImplausible) {
  const newMissState = { __menuBaseline: Math.max(menuBaseline, summary.total_items_checked) };
  const archivedThisRun = new Set();

  // A product with any variant still on the menu is never "missing", whatever
  // its other variants look like.
  const productsOnMenu = new Set([...skuMap].filter(([k]) => seenSkus.has(k)).map(([, v]) => v.productId));

  for (const [sku, cached] of skuMap) {
    if (!sku.startsWith("UT-") || seenSkus.has(sku)) continue; // not ours, or still present
    if (productsOnMenu.has(cached.productId)) continue;
    const missCount = (missState[sku] || 0) + 1;
    if (missCount < 2) {
      newMissState[sku] = missCount; // first miss — wait for a second before archiving
      continue;
    }
    if (cached.status === "archived" || archivedThisRun.has(cached.productId)) continue; // already handled
    try {
      await axios.put(
        `${shopifyBase}/products/${cached.productId}.json`,
        { product: { id: cached.productId, status: "archived" } },
        { headers: shopifyHeaders }
      );
      archivedThisRun.add(cached.productId);
      summary.archived_items++;
      exportPatches.set(cached.productId, { id: cached.productId, title: cached.title, hasImage: cached.hasImage });
      console.log(`Archived: ${cached.title} (missing from Untappd's menu for 2+ runs)`);
    } catch (err) {
      console.log(`Failed to archive ${cached.title}: ${extractError(err)}`);
    }
    // Not carried into newMissState — either archived now, or already was, so no
    // need to keep tracking a miss-streak for it going forward.
  }

  try {
    writeFileSync(STATE_FILE, JSON.stringify(newMissState));
  } catch (err) {
    console.log(`Warning: could not write sync-state.json: ${err.message}`);
  }
} else {
  // A single bad fetch (e.g. Untappd returning a transient 403) is common and
  // self-heals on the next run 5 min later — alerting on every one of those is
  // just noise. Only page once the SAME problem has persisted across 2
  // consecutive runs, mirroring the miss-streak buffer already used for
  // archiving above. The streak lives in sync-state.json and resets to 0
  // implicitly the next time a good run rebuilds that file from scratch.
  const badFetchStreak = (missState.__badFetchStreak || 0) + 1;
  console.log(`Skipping archive pass — menu size ${summary.total_items_checked} is implausibly low vs baseline ${menuBaseline} (likely a partial/bad Untappd fetch). Bad-fetch streak: ${badFetchStreak}.`);
  try {
    writeFileSync(STATE_FILE, JSON.stringify({ ...missState, __badFetchStreak: badFetchStreak }));
  } catch (err) {
    console.log(`Warning: could not write sync-state.json: ${err.message}`);
  }
  if (badFetchStreak >= 2) {
    await sendAlert(
      "Untappd menu size dropped suspiciously — archive pass skipped",
      `This run only found ${summary.total_items_checked} items, vs a recent baseline of ${menuBaseline}, for ${badFetchStreak} runs in a row. That's too large a drop to trust for archiving decisions, so the archive pass has been skipped again — no products were touched. This is no longer a one-off blip; worth checking why the Untappd fetch is failing repeatedly.`
    );
  }
}

const elapsedMin = (Date.now() - runStart) / 60000;

console.log("\n--- Sync complete ---");
console.log(`Total checked: ${summary.total_items_checked}`);
console.log(`Created: ${summary.new_beers_added}`);
console.log(`Updated: ${summary.existing_beers_updated}`);
console.log(`Unchanged (skipped): ${summary.unchanged_items}`);
console.log(`Archived: ${summary.archived_items}`);
console.log(`Failed: ${summary.failed_items}`);
console.log(`Duration: ${elapsedMin.toFixed(1)} min`);

// Trigger cadence is 5 min — a run taking most of that risks the next trigger
// queuing up behind it instead of running on time, which compounds every cycle
// if it keeps happening. 3 min leaves a real buffer.
const DURATION_ALERT_MIN = 3;
const FAILURE_ALERT_COUNT = 3;
if (elapsedMin > DURATION_ALERT_MIN) {
  await sendAlert(
    "sync run is running long",
    `This run took ${elapsedMin.toFixed(1)} min, out of a 5 min trigger interval — getting close to or over the ceiling where runs start queuing up behind each other instead of finishing before the next one fires.\n\nChecked: ${summary.total_items_checked} | Created: ${summary.new_beers_added} | Updated: ${summary.existing_beers_updated} | Unchanged: ${summary.unchanged_items} | Failed: ${summary.failed_items}\n\nWorth checking whether runs are backing up in the Actions history, and considering a longer interval if this keeps happening.`
  );
}
if (summary.failed_items > FAILURE_ALERT_COUNT) {
  await sendAlert(
    `${summary.failed_items} item(s) failed to sync`,
    `${summary.failed_items} of ${summary.total_items_checked} items failed this run — check the Action log for specifics. A spike like this can be a sign of Shopify API rate-limiting, which becomes more likely the more often the sync runs.\n\nChecked: ${summary.total_items_checked} | Created: ${summary.new_beers_added} | Updated: ${summary.existing_beers_updated} | Unchanged: ${summary.unchanged_items} | Duration: ${elapsedMin.toFixed(1)} min`
  );
}

// Write products.json for the Netlify photo uploader. Reuses the catalog already
// fetched at the top instead of re-fetching everything again — patched with
// anything created or updated this run so titles/images stay current.
try {
  const merged = new Map();
  for (const p of allProducts) {
    merged.set(p.id, { id: p.id, title: p.title, hasImage: (p.images || []).length > 0 });
  }
  for (const [id, patch] of exportPatches) {
    merged.set(id, patch);
  }
  const productsJson = [...merged.values()];
  writeFileSync("public/products.json", JSON.stringify(productsJson));
  console.log(`Wrote public/products.json (${productsJson.length} products)`);
} catch (err) {
  console.log(`Warning: could not write products.json: ${err.message}`);
}
