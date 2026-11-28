import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { registerShippingBillingTools } from "./shipping-billing-tools";
import { registerOfficialStoreTools } from "./official-store-tools";

interface Env {
  MELI_CLIENT_ID?: string;
  MELI_CLIENT_SECRET?: string;
  MELI_REDIRECT_URI?: string;
  MCP_SHARED_SECRET?: string;
  MELI_TOKENS?: KVNamespace;
  TRAY_CONSUMER_KEY?: string;
  TRAY_CONSUMER_SECRET?: string;
  TRAY_WRITES_ENABLED?: string;
  ADS_WRITES_ENABLED?: string;
  LISTING_WRITES_ENABLED?: string;
  PROMOTION_WRITES_ENABLED?: string;
}

type StoredToken = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  scope?: string;
  user_id?: number;
  expires_at: number;
};

const MELI_API = "https://api.mercadolibre.com";
const MELI_AUTH = "https://auth.mercadolivre.com.br/authorization";
const TOKEN_KEY = "mercadolivre:oauth:tokens";
const SAO_PAULO_TZ = "America/Sao_Paulo";
const SERVER_VERSION = "0.17.33";

function textResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, null, 2)
      }
    ]
  };
}

function requireOAuthConfig(env: Env) {
  if (!env.MELI_CLIENT_ID || !env.MELI_CLIENT_SECRET || !env.MELI_REDIRECT_URI) {
    throw new Error("Credenciais OAuth do Mercado Livre ainda nao configuradas na Cloudflare.");
  }
  if (!env.MELI_TOKENS) {
    throw new Error("Binding MELI_TOKENS ainda nao configurado na Cloudflare.");
  }

  return {
    clientId: env.MELI_CLIENT_ID,
    clientSecret: env.MELI_CLIENT_SECRET,
    redirectUri: env.MELI_REDIRECT_URI,
    tokens: env.MELI_TOKENS
  };
}

async function postToken(env: Env, params: Record<string, string>): Promise<any> {
  const { clientId, clientSecret } = requireOAuthConfig(env);
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    ...params
  });

  const response = await fetch(`${MELI_API}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const raw = await response.text();
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }

  if (!response.ok) {
    const message =
      data && typeof data === "object"
        ? data.message || data.error || JSON.stringify(data)
        : String(data);
    throw new Error(`OAuth Mercado Livre ${response.status}: ${message}`);
  }

  return data;
}

async function saveTokenResponse(env: Env, data: any): Promise<StoredToken> {
  const { tokens } = requireOAuthConfig(env);
  if (!data?.access_token || !data?.refresh_token) {
    throw new Error("Resposta OAuth do Mercado Livre nao trouxe access_token/refresh_token.");
  }

  const token: StoredToken = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    token_type: data.token_type || "Bearer",
    scope: data.scope,
    user_id: data.user_id,
    expires_at: Date.now() + Number(data.expires_in || 21600) * 1000
  };

  await tokens.put(TOKEN_KEY, JSON.stringify(token));
  return token;
}

async function loadToken(env: Env): Promise<StoredToken | null> {
  const { tokens } = requireOAuthConfig(env);
  return (await tokens.get(TOKEN_KEY, "json")) as StoredToken | null;
}

async function refreshToken(env: Env): Promise<StoredToken> {
  const current = await loadToken(env);
  if (!current?.refresh_token) {
    throw new Error("Mercado Livre ainda nao autorizado. Abra /oauth/start para conectar a conta.");
  }

  try {
    const data = await postToken(env, {
      grant_type: "refresh_token",
      refresh_token: current.refresh_token
    });
    return await saveTokenResponse(env, data);
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    const latest = await loadToken(env);
    if (
      latest?.access_token &&
      latest.access_token !== current.access_token &&
      latest.expires_at > Date.now() + 30_000
    ) {
      return latest;
    }
    throw error;
  }
}

async function getAccessToken(env: Env): Promise<string> {
  const token = await loadToken(env);
  if (!token?.access_token) {
    throw new Error("Mercado Livre ainda nao autorizado. Abra /oauth/start para conectar a conta.");
  }

  if (token.expires_at <= Date.now() + 60_000) {
    return (await refreshToken(env)).access_token;
  }

  return token.access_token;
}

async function parseApiResponse(response: Response): Promise<any> {
  if (response.status === 204) return null;
  const raw = await response.text();
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return raw;
  }
}


async function meliSellerPromotionWrite(
  env: Env,
  method: MeliWriteMethod,
  itemId: string,
  sellerId: string,
  body?: unknown,
  query: Record<string, string | undefined> = {}
): Promise<{ data: any; path_used: string; flow: string }> {
  const oldUrl = new URL(
    `/seller-promotions/items/${encodeURIComponent(itemId)}`,
    MELI_API
  );
  oldUrl.searchParams.set("app_version", "v2");
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") oldUrl.searchParams.set(key, value);
  }

  const marketplaceUrl = new URL(
    `/marketplace/seller-promotions/items/${encodeURIComponent(itemId)}`,
    MELI_API
  );
  marketplaceUrl.searchParams.set("user_id", sellerId);
  marketplaceUrl.searchParams.set("callers", sellerId);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") marketplaceUrl.searchParams.set(key, value);
  }

  const attempts: Array<{ flow: string; status: number; message: string }> = [];
  const candidates = [
    {
      flow: "local_v2",
      url: oldUrl,
      headers: {} as Record<string, string>
    },
    {
      flow: "marketplace_v2_seller_caller",
      url: marketplaceUrl,
      headers: {
        version: "v2",
        "X-Caller-Id": sellerId,
        ...(env.MELI_CLIENT_ID
          ? {
              "X-Client-Id": String(env.MELI_CLIENT_ID)
            }
          : {})
      } as Record<string, string>
    },
    {
      flow: "marketplace_v2_query_only",
      url: marketplaceUrl,
      headers: {
        version: "v2"
      } as Record<string, string>
    }
  ];

  for (const candidate of candidates) {
    let accessToken = await getAccessToken(env);
    const makeRequest = (token: string) =>
      fetch(candidate.url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...candidate.headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });

    let response = await makeRequest(accessToken);
    if (response.status === 401) {
      accessToken = (await refreshToken(env)).access_token;
      response = await makeRequest(accessToken);
    }

    const data = await parseApiResponse(response);
    if (response.ok || response.status === 204) {
      return {
        data,
        path_used: candidate.url.pathname + candidate.url.search,
        flow: candidate.flow
      };
    }

    const message =
      data && typeof data === "object"
        ? data.message || data.error || JSON.stringify(data)
        : String(data);
    attempts.push({ flow: candidate.flow, status: response.status, message });

    const normalized = String(message || "").toLowerCase();
    const localEndpointUnavailable =
      response.status === 403 ||
      response.status === 404 ||
      response.status === 405 ||
      response.status === 409 ||
      response.status >= 500 ||
      normalized.includes("oops! something went wrong") ||
      normalized.includes("no offers found for item") ||
      normalized.includes("resource not found") ||
      normalized.includes("invalid promotion type");
    const canFallback =
      candidate.flow !== "marketplace_v2_query_only" &&
      (
        localEndpointUnavailable ||
        normalized.includes("invalid caller.id") ||
        normalized.includes("forbidden")
      );

    if (canFallback) continue;

    throw new Error(
      `Falha de escrita de promocao. Tentativas: ${attempts
        .map((attempt) => `${attempt.flow} ${attempt.status} -> ${attempt.message}`)
        .join(" | ")}`
    );
  }

  throw new Error(
    `Falha de escrita de promocao. Tentativas: ${attempts
      .map((attempt) => `${attempt.flow} ${attempt.status} -> ${attempt.message}`)
      .join(" | ")}`
  );
}

async function meliGet(
  env: Env,
  path: string,
  params: Record<string, string | undefined> = {},
  extraHeaders: Record<string, string> = {}
): Promise<any> {
  const url = new URL(path, MELI_API);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, value);
    }
  }

  let accessToken = await getAccessToken(env);
  const makeRequest = (token: string) =>
    fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...extraHeaders
      }
    });

  let response = await makeRequest(accessToken);

  if (response.status === 401) {
    accessToken = (await refreshToken(env)).access_token;
    response = await makeRequest(accessToken);
  }

  const data = await parseApiResponse(response);

  if (!response.ok && response.status !== 204) {
    const message =
      data && typeof data === "object"
        ? data.message || data.error || JSON.stringify(data)
        : String(data);
    throw new Error(`Mercado Livre API ${response.status}: ${message}`);
  }

  return data;
}


type MeliWriteMethod = "POST" | "PUT" | "DELETE";

async function meliWrite(
  env: Env,
  method: MeliWriteMethod,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<{ data: any; path_used: string }> {
  const candidatePaths = path.startsWith("/marketplace/advertising/")
    ? [path.replace("/marketplace/advertising/", "/advertising/"), path]
    : [path];
  const failureLabel = candidatePaths.some((candidatePath) =>
    candidatePath.includes("/advertising/")
  )
    ? "Falha de escrita Product Ads"
    : "Falha de escrita Mercado Livre";

  let lastError: Error | null = null;
  const attempts: Array<{ path: string; status: number; message: string }> = [];

  for (let index = 0; index < candidatePaths.length; index += 1) {
    const candidatePath = candidatePaths[index];
    const url = new URL(candidatePath, MELI_API);
    let accessToken = await getAccessToken(env);

    const makeRequest = (token: string) =>
      fetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...extraHeaders
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });

    let response = await makeRequest(accessToken);
    if (response.status === 401) {
      accessToken = (await refreshToken(env)).access_token;
      response = await makeRequest(accessToken);
    }

    const data = await parseApiResponse(response);
    if (response.ok || response.status === 204) {
      return { data, path_used: candidatePath };
    }

    const message =
      data && typeof data === "object"
        ? [
            data.message || data.error || "erro_sem_mensagem",
            Array.isArray(data.cause) && data.cause.length > 0
              ? JSON.stringify(data.cause)
              : null
          ]
            .filter(Boolean)
            .join(" | causes: ")
        : String(data);
    attempts.push({
      path: candidatePath,
      status: response.status,
      message
    });
    const error = new Error(`Mercado Livre API ${response.status}: ${message}`);

    if ([401, 403, 404].includes(response.status) && index < candidatePaths.length - 1) {
      lastError = error;
      continue;
    }

    throw new Error(
      `${failureLabel}. Tentativas: ${attempts
        .map((attempt) => `${attempt.status} ${attempt.path} -> ${attempt.message}`)
        .join(" | ")}`
    );
  }

  if (attempts.length > 0) {
    throw new Error(
      `${failureLabel}. Tentativas: ${attempts
        .map((attempt) => `${attempt.status} ${attempt.path} -> ${attempt.message}`)
        .join(" | ")}`
    );
  }

  throw lastError ?? new Error("Falha desconhecida ao gravar no Mercado Livre.");
}

function formatSaoPaulo(value: unknown) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: SAO_PAULO_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function getSellerSku(item: any) {
  if (typeof item?.seller_sku === "string" && item.seller_sku) return item.seller_sku;
  if (!Array.isArray(item?.attributes)) return null;
  const sellerSku = item.attributes.find((attribute: any) => attribute?.id === "SELLER_SKU");
  return sellerSku?.value_name ?? sellerSku?.values?.[0]?.name ?? null;
}


function compactTechnicalAttribute(attribute: any) {
  return {
    id: attribute?.id ?? null,
    name: attribute?.name ?? null,
    value_id: attribute?.value_id ?? null,
    value_name: attribute?.value_name ?? null,
    value_struct: attribute?.value_struct ?? null,
    values: Array.isArray(attribute?.values)
      ? attribute.values.map((value: any) => ({
          id: value?.id ?? null,
          name: value?.name ?? null,
          struct: value?.struct ?? null
        }))
      : [],
    attribute_group_id: attribute?.attribute_group_id ?? null,
    attribute_group_name: attribute?.attribute_group_name ?? null,
    value_type: attribute?.value_type ?? null
  };
}

function technicalSpecAttributes(payload: any) {
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  const result: any[] = [];

  for (const group of groups) {
    const components = Array.isArray(group?.components) ? group.components : [];
    for (const component of components) {
      const attributes = Array.isArray(component?.attributes) ? component.attributes : [];
      for (const attribute of attributes) {
        result.push({
          ...attribute,
          group_id: group?.id ?? null,
          group_label: group?.label ?? null,
          component: component?.component ?? null,
          ui_config: component?.ui_config ?? {}
        });
      }
    }
  }

  return result;
}

function attributeTagEnabled(tags: any, tag: string) {
  if (Array.isArray(tags)) return tags.includes(tag);
  return Boolean(tags && typeof tags === "object" && tags[tag] === true);
}

function attributeHasValue(attribute: any) {
  if (!attribute) return false;
  if (attribute?.value_id === "-1") return true;
  if (attribute?.value_name !== null && attribute?.value_name !== undefined && String(attribute.value_name).trim() !== "") {
    return true;
  }
  if (Array.isArray(attribute?.values)) {
    return attribute.values.some(
      (value: any) =>
        value?.id === "-1" ||
        (value?.name !== null && value?.name !== undefined && String(value.name).trim() !== "")
    );
  }
  return false;
}

function mergeTechnicalDefinitions(categoryAttributes: any[], technicalInput: any) {
  const byId = new Map<string, any>();

  for (const attribute of Array.isArray(categoryAttributes) ? categoryAttributes : []) {
    if (!attribute?.id) continue;
    byId.set(String(attribute.id), {
      id: String(attribute.id),
      name: attribute?.name ?? null,
      value_type: attribute?.value_type ?? null,
      value_max_length: attribute?.value_max_length ?? null,
      hierarchy: attribute?.hierarchy ?? null,
      relevance: attribute?.relevance ?? null,
      attribute_group_id: attribute?.attribute_group_id ?? null,
      attribute_group_name: attribute?.attribute_group_name ?? null,
      category_tags: attribute?.tags ?? {},
      technical_tags: [],
      ui_config: {},
      values: Array.isArray(attribute?.values) ? attribute.values : [],
      source_category_attributes: true,
      source_technical_specs: false
    });
  }

  for (const attribute of technicalSpecAttributes(technicalInput)) {
    if (!attribute?.id) continue;
    const id = String(attribute.id);
    const current = byId.get(id) ?? {
      id,
      name: null,
      value_type: null,
      value_max_length: null,
      hierarchy: null,
      relevance: null,
      attribute_group_id: null,
      attribute_group_name: null,
      category_tags: {},
      technical_tags: [],
      ui_config: {},
      values: [],
      source_category_attributes: false,
      source_technical_specs: false
    };

    byId.set(id, {
      ...current,
      name: attribute?.name ?? current.name,
      value_type: attribute?.value_type ?? current.value_type,
      value_max_length: attribute?.value_max_length ?? current.value_max_length,
      hierarchy: attribute?.hierarchy ?? current.hierarchy,
      relevance: attribute?.relevance ?? current.relevance,
      attribute_group_id: attribute?.group_id ?? current.attribute_group_id,
      attribute_group_name: attribute?.group_label ?? current.attribute_group_name,
      technical_tags: Array.isArray(attribute?.tags) ? attribute.tags : [],
      ui_config: attribute?.ui_config ?? {},
      values:
        Array.isArray(attribute?.values) && attribute.values.length > 0
          ? attribute.values
          : current.values,
      source_technical_specs: true
    });
  }

  return byId;
}

function compactTechnicalDefinition(definition: any, currentAttribute: any, condition: unknown) {
  const required =
    attributeTagEnabled(definition?.technical_tags, "required") ||
    attributeTagEnabled(definition?.category_tags, "required") ||
    (String(condition || "").toLowerCase() === "new" &&
      attributeTagEnabled(definition?.category_tags, "new_required"));

  const values = Array.isArray(definition?.values) ? definition.values : [];
  return {
    id: definition?.id ?? null,
    name: definition?.name ?? null,
    required,
    conditional_required: attributeTagEnabled(definition?.category_tags, "conditional_required"),
    catalog_required:
      attributeTagEnabled(definition?.technical_tags, "catalog_required") ||
      attributeTagEnabled(definition?.category_tags, "catalog_listing_required"),
    value_type: definition?.value_type ?? null,
    value_max_length: definition?.value_max_length ?? null,
    hierarchy: definition?.hierarchy ?? null,
    relevance: definition?.relevance ?? null,
    grupo: definition?.attribute_group_name ?? null,
    permite_valor_personalizado: definition?.ui_config?.allow_custom_value === true,
    valores_sugeridos_total: values.length,
    valores_sugeridos: values.slice(0, 30).map((value: any) => ({
      id: value?.id ?? null,
      name: value?.name ?? null
    })),
    atual: currentAttribute ? compactTechnicalAttribute(currentAttribute) : null,
    preenchido: attributeHasValue(currentAttribute)
  };
}

function compactListing(item: any) {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    sub_status: item.sub_status,
    category_id: item.category_id,
    price: item.price,
    base_price: item.base_price,
    original_price: item.original_price,
    currency_id: item.currency_id,
    available_quantity: item.available_quantity,
    sold_quantity: item.sold_quantity,
    seller_sku: getSellerSku(item),
    seller_custom_field: item.seller_custom_field,
    listing_type_id: item.listing_type_id,
    inventory_id: item.inventory_id,
    user_product_id: item.user_product_id ?? null,
    family_id: item.family_id ?? null,
    family_name: item.family_name ?? null,
    catalog_product_id: item.catalog_product_id ?? null,
    channels: Array.isArray(item.channels) ? item.channels : [],
    tags: Array.isArray(item.tags) ? item.tags : [],
    permalink: item.permalink,
    logistic_type: item.shipping?.logistic_type,
    shipping_mode: item.shipping?.mode ?? null,
    free_shipping: item.shipping?.free_shipping,
    catalog_listing: item.catalog_listing ?? false,
    date_created: item.date_created ?? null,
    date_created_sao_paulo: formatSaoPaulo(item.date_created),
    last_updated: item.last_updated ?? null,
    last_updated_sao_paulo: formatSaoPaulo(item.last_updated),
    pictures_count: Array.isArray(item.pictures) ? item.pictures.length : 0
  };
}

function compactItem(item: any) {
  return {
    ...compactListing(item),
    variations: Array.isArray(item.variations)
      ? item.variations.map((variation: any) => ({
          id: variation.id,
          price: variation.price,
          available_quantity: variation.available_quantity,
          sold_quantity: variation.sold_quantity,
          seller_sku: getSellerSku(variation),
          seller_custom_field: variation.seller_custom_field,
          inventory_id: variation.inventory_id,
          attributes: Array.isArray(variation.attribute_combinations)
            ? variation.attribute_combinations.map((attribute: any) => ({
                id: attribute.id,
                name: attribute.name,
                value_id: attribute.value_id,
                value_name: attribute.value_name
              }))
            : []
        }))
      : []
  };
}

function compactOrder(order: any) {
  return {
    id: order.id,
    status: order.status,
    date_created: order.date_created,
    date_created_sao_paulo: formatSaoPaulo(order.date_created),
    date_closed: order.date_closed,
    date_closed_sao_paulo: formatSaoPaulo(order.date_closed),
    total_amount: order.total_amount,
    paid_amount: order.paid_amount,
    currency_id: order.currency_id,
    pack_id: order.pack_id,
    shipping_id: order.shipping?.id ?? null,
    items: Array.isArray(order.order_items)
      ? order.order_items.map((orderItem: any) => ({
          item_id: orderItem.item?.id,
          title: orderItem.item?.title,
          seller_sku: orderItem.item?.seller_sku,
          variation_id: orderItem.item?.variation_id,
          quantity: orderItem.quantity,
          unit_price: orderItem.unit_price,
          full_unit_price: orderItem.full_unit_price,
          sale_fee: orderItem.sale_fee
        }))
      : []
  };
}

function chunkArray<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

const ITEM_FIELDS = [
  "id",
  "title",
  "status",
  "sub_status",
  "category_id",
  "condition",
  "price",
  "base_price",
  "original_price",
  "currency_id",
  "available_quantity",
  "sold_quantity",
  "listing_type_id",
  "seller_custom_field",
  "inventory_id",
  "user_product_id",
  "family_id",
  "family_name",
  "catalog_product_id",
  "channels",
  "tags",
  "permalink",
  "shipping",
  "catalog_listing",
  "date_created",
  "last_updated",
  "pictures",
  "attributes"
];

const BULK_ITEM_ATTRIBUTES = ITEM_FIELDS.map((field) => `body.${field}`).join(",");
const LEGACY_ITEM_ATTRIBUTES = ITEM_FIELDS.join(",");

function unwrapMultiGet(payload: any) {
  const entries = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.results)
      ? payload.results
      : [];

  return entries.flatMap((entry: any) => {
    const status = Number(entry?.status_code ?? entry?.code ?? entry?.status ?? 200);
    const body = entry?.body ?? (entry?.id && entry?.title ? entry : null);
    if (!body || status < 200 || status >= 300) return [];
    return [body];
  });
}

async function getItemsBulk(env: Env, ids: string[]) {
  if (ids.length === 0) {
    return { items: [] as any[], source: "none", errors: [] as string[] };
  }

  const batches = chunkArray(ids, 20);
  const items: any[] = [];
  const errors: string[] = [];
  let usedBulk = false;
  let usedLegacy = false;

  for (const batch of batches) {
    let parsed: any[] = [];

    try {
      const response = await meliGet(env, "/items/bulk", {
        ids: batch.join(","),
        attributes: BULK_ITEM_ATTRIBUTES
      });
      parsed = unwrapMultiGet(response);
      if (parsed.length > 0) usedBulk = true;
    } catch (error) {
      errors.push(`bulk: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (parsed.length === 0) {
      try {
        const legacy = await meliGet(env, "/items", {
          ids: batch.join(","),
          attributes: LEGACY_ITEM_ATTRIBUTES
        });
        parsed = unwrapMultiGet(legacy);
        if (parsed.length > 0) usedLegacy = true;
      } catch (error) {
        errors.push(`legacy: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    items.push(...parsed);
  }

  return {
    items,
    source: usedBulk && usedLegacy ? "items_bulk+legacy" : usedBulk ? "items_bulk" : usedLegacy ? "items_legacy" : "none",
    errors
  };
}


function listingWritesEnabled(env: Env) {
  return String(env.LISTING_WRITES_ENABLED || "").trim().toLowerCase() === "true";
}

function requireListingWritesEnabled(env: Env) {
  if (!listingWritesEnabled(env)) {
    throw new Error(
      "Escrita de anuncios desabilitada no servidor. Ative LISTING_WRITES_ENABLED=true antes de gravar."
    );
  }
}


function promotionWritesEnabled(env: Env) {
  return String(env.PROMOTION_WRITES_ENABLED || "").trim().toLowerCase() === "true";
}

function requirePromotionWritesEnabled(env: Env) {
  if (!promotionWritesEnabled(env)) {
    throw new Error(
      "Escrita de promocoes desabilitada no servidor. Ative PROMOTION_WRITES_ENABLED=true antes de gravar."
    );
  }
}

async function recordOperationAudit(env: Env, prefix: string, entry: Record<string, unknown>) {
  if (!env.MELI_TOKENS) return null;
  const timestamp = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.MELI_TOKENS.put(
    `${prefix}:${timestamp}:${id}`,
    JSON.stringify({ id, timestamp, ...entry }),
    { expirationTtl: 60 * 60 * 24 * 180 }
  );
  return id;
}

async function getItemPromotions(env: Env, itemId: string) {
  const data = await meliGet(
    env,
    `/seller-promotions/items/${encodeURIComponent(itemId)}`,
    { app_version: "v2" }
  );
  return Array.isArray(data)
    ? data
    : Array.isArray(data?.results)
      ? data.results
      : [];
}

function promotionIdOf(entry: any) {
  return String(entry?.promotion_id ?? entry?.id ?? "");
}

async function chooseListingForWrite(
  env: Env,
  reference: string,
  mlbId?: string
) {
  const resolved = await resolveListingReference(env, reference);
  const items = resolved.items;
  if (items.length === 0) {
    throw new Error("Nenhum item foi encontrado para a referencia informada.");
  }
  if (mlbId) {
    const selected = items.find((item: any) => String(item?.id) === String(mlbId));
    if (!selected) {
      throw new Error("O mlb_id informado nao pertence ao MLB/MLBU consultado.");
    }
    return { resolved, selected, ambiguous: items.length > 1 };
  }
  if (items.length > 1) {
    return { resolved, selected: null, ambiguous: true };
  }
  return { resolved, selected: items[0], ambiguous: false };
}

async function resolveListingReference(env: Env, reference: string) {
  const normalized = String(reference || "").trim().toUpperCase();
  const me = await meliGet(env, "/users/me");

  if (/^MLB\d+$/.test(normalized)) {
    const item = await meliGet(env, `/items/${encodeURIComponent(normalized)}`, {
      include_attributes: "all"
    });
    if (String(item?.seller_id ?? "") !== String(me?.id ?? "")) {
      throw new Error("O MLB informado nao pertence a conta autorizada da Stop Kar.");
    }
    return {
      reference_type: "item",
      reference: normalized,
      user_product_id: item?.user_product_id ?? null,
      item_ids: [normalized],
      items: [item],
      errors: [] as string[]
    };
  }

  if (!/^MLBU\d+$/.test(normalized)) {
    throw new Error("Informe um codigo valido no formato MLB123... ou MLBU123....");
  }

  const search = await meliGet(
    env,
    `/users/${encodeURIComponent(String(me.id))}/items/search`,
    {
      user_product_id: normalized,
      limit: "50"
    }
  );

  const ids: string[] = Array.isArray(search?.results)
    ? search.results
        .map((entry: any) => (typeof entry === "string" ? entry : entry?.id))
        .filter((id: unknown): id is string => typeof id === "string" && /^MLB\d+$/.test(id))
    : [];

  if (ids.length === 0) {
    throw new Error(`Nenhum item MLB da Stop Kar foi encontrado para o User Product ${normalized}.`);
  }

  const bulk = await getItemsBulk(env, ids);
  const byId = new Map(
    bulk.items.map((item: any) => [String(item?.id || ""), item] as const)
  );
  const errors = [...bulk.errors];

  for (const id of ids) {
    if (byId.has(id)) continue;
    try {
      const item = await meliGet(env, `/items/${encodeURIComponent(id)}`, {
        include_attributes: "all"
      });
      byId.set(id, item);
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const items = ids.map((id) => byId.get(id)).filter(Boolean);
  if (items.length === 0) {
    throw new Error(
      `O User Product ${normalized} foi localizado, mas os detalhes dos itens nao puderam ser consultados.`
    );
  }

  return {
    reference_type: "user_product",
    reference: normalized,
    user_product_id: normalized,
    item_ids: ids,
    items,
    errors
  };
}

async function recordListingAudit(env: Env, entry: Record<string, unknown>) {
  if (!env.MELI_TOKENS) return null;
  const timestamp = new Date().toISOString();
  const id = crypto.randomUUID();
  const key = `listing:audit:${timestamp}:${id}`;
  await env.MELI_TOKENS.put(
    key,
    JSON.stringify({
      id,
      timestamp,
      ...entry
    }),
    { expirationTtl: 60 * 60 * 24 * 180 }
  );
  return id;
}

async function getOrderShipments(env: Env, orderId: string | number) {
  const data = await meliGet(
    env,
    `/orders/${encodeURIComponent(String(orderId))}/shipments`,
    { hosted: "true" },
    { "X-New-Domain": "true" }
  );

  const shipments = data == null ? [] : Array.isArray(data) ? data : [data];
  return shipments.filter((shipment: any) => shipment && (shipment.type === "forward" || !shipment.type));
}

function shipmentWasDispatched(shipment: any) {
  if (!shipment) return false;
  if (shipment.status_history?.date_shipped) return true;
  return ["shipped", "delivered", "not_delivered"].includes(String(shipment.status || ""));
}

function logisticLabel(type: unknown) {
  switch (String(type || "")) {
    case "fulfillment":
      return "Full";
    case "xd_drop_off":
      return "Coletas/Places/Agencia Mercado Livre";
    case "drop_off":
      return "Mercado Envios drop-off";
    case "cross_docking":
      return "Cross docking";
    case "self_service":
      return "Flex/Self service";
    default:
      return type || null;
  }
}

async function getShipmentSummary(env: Env, shipmentRef: any) {
  const shipmentId = shipmentRef?.id;
  if (!shipmentId) return null;

  const shipment = await meliGet(
    env,
    `/shipments/${encodeURIComponent(String(shipmentId))}`,
    {},
    { "x-format-new": "true" }
  );

  const logisticType = shipment?.logistic?.type ?? shipment?.logistic_type ?? null;
  const isFulfillment = logisticType === "fulfillment";
  const isCancelled = shipment?.status === "cancelled";
  const dispatched = shipmentWasDispatched(shipment);

  let sla: any = null;
  let slaError: string | null = null;

  if (!isFulfillment && !isCancelled) {
    try {
      sla = await meliGet(env, `/shipments/${encodeURIComponent(String(shipmentId))}/sla`);
    } catch (error) {
      slaError = error instanceof Error ? error.message : String(error);
    }
  }

  let shippingCosts: any = null;
  let shippingCostsError: string | null = null;
  if (!isCancelled) {
    try {
      const costs = await meliGet(
        env,
        `/shipments/${encodeURIComponent(String(shipmentId))}/costs`,
        {},
        { "x-format-new": "true" }
      );

      const senders = Array.isArray(costs?.senders) ? costs.senders : [];
      const sellerCost = senders.reduce((sum: number, sender: any) => {
        const value = Number(sender?.cost);
        return sum + (Number.isFinite(value) ? value : 0);
      }, 0);

      shippingCosts = {
        gross_amount: costs?.gross_amount ?? null,
        receiver_cost: costs?.receiver?.cost ?? null,
        seller_cost: Number(sellerCost.toFixed(2)),
        senders: senders.map((sender: any) => ({
          user_id: sender?.user_id ?? null,
          cost: sender?.cost ?? null,
          compensation: sender?.compensation ?? null
        }))
      };
    } catch (error) {
      shippingCostsError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    id: shipmentId,
    type: shipmentRef?.type ?? shipment?.logistic?.direction ?? null,
    status: shipment?.status ?? null,
    substatus: shipment?.substatus ?? null,
    logistic_mode: shipment?.logistic?.mode ?? shipment?.mode ?? null,
    logistic_type: logisticType,
    logistic_label: logisticLabel(logisticType),
    tags: Array.isArray(shipment?.tags) ? shipment.tags : [],
    date_created: shipment?.date_created ?? null,
    date_created_sao_paulo: formatSaoPaulo(shipment?.date_created),
    last_updated: shipment?.last_updated ?? null,
    date_handling: shipment?.status_history?.date_handling ?? null,
    date_shipped: shipment?.status_history?.date_shipped ?? null,
    pendente_despacho: !isFulfillment && !isCancelled && !dispatched,
    sla: sla
      ? {
          status: sla.status ?? null,
          service: sla.service ?? null,
          expected_date: sla.expected_date ?? null,
          expected_date_sao_paulo: formatSaoPaulo(sla.expected_date),
          last_updated: sla.last_updated ?? null
        }
      : null,
    sla_error: slaError,
    shipping_costs: shippingCosts,
    shipping_costs_error: shippingCostsError
  };
}

async function enrichOrderWithShipments(env: Env, order: any) {
  try {
    const refs = await getOrderShipments(env, order.id);
    const shipments = await Promise.all(refs.map((ref: any) => getShipmentSummary(env, ref)));
    return {
      ...compactOrder(order),
      shipments: shipments.filter(Boolean)
    };
  } catch (error) {
    return {
      ...compactOrder(order),
      shipments: [],
      shipment_error: error instanceof Error ? error.message : String(error)
    };
  }
}


function percentDiscount(originalPrice: unknown, currentPrice: unknown) {
  const original = Number(originalPrice);
  const current = Number(currentPrice);
  if (
    !Number.isFinite(original) ||
    !Number.isFinite(current) ||
    original <= 0 ||
    current <= 0 ||
    current > original
  ) {
    return null;
  }

  return Number((((original - current) / original) * 100).toFixed(2));
}

function compactPromotionItem(entry: any) {
  return {
    id: entry?.id ?? null,
    promotion_id: entry?.promotion_id ?? entry?.id ?? null,
    ref_id: entry?.ref_id ?? entry?.offer_id ?? null,
    offer_id: entry?.offer_id ?? null,
    candidate_id: entry?.candidate_id ?? null,
    promotion_type: entry?.promotion_type ?? null,
    deal_price: entry?.deal_price ?? null,
    top_deal_price: entry?.top_deal_price ?? null,
    currency_id: entry?.currency_id ?? null,
    raw_keys: entry && typeof entry === "object" ? Object.keys(entry).sort() : [],
    type: entry?.type ?? null,
    sub_type: entry?.sub_type ?? null,
    status: entry?.status ?? null,
    name: entry?.name ?? null,
    price: entry?.price ?? null,
    original_price: entry?.original_price ?? null,
    desconto_total_percentual: percentDiscount(entry?.original_price, entry?.price),
    min_discounted_price: entry?.min_discounted_price ?? null,
    max_discounted_price: entry?.max_discounted_price ?? null,
    suggested_discounted_price: entry?.suggested_discounted_price ?? null,
    seller_percentage: entry?.seller_percentage ?? null,
    meli_percentage: entry?.meli_percentage ?? null,
    start_date: entry?.start_date ?? null,
    end_date: entry?.end_date ?? entry?.finish_date ?? null,
    boosted_offer: entry?.boosted_offer ?? false,
    discount_meli_boosted_percentage: entry?.discount_meli_boosted_percentage ?? null,
    discount_meli_boost_amount: entry?.discount_meli_boost_amount ?? null,
    total_price_for_boosted_offer: entry?.total_price_for_boosted_offer ?? null
  };
}


const PRODUCT_ADS_METRICS = [
  "clicks",
  "prints",
  "cost",
  "cpc",
  "ctr",
  "direct_amount",
  "indirect_amount",
  "total_amount",
  "direct_units_quantity",
  "indirect_units_quantity",
  "units_quantity",
  "direct_items_quantity",
  "indirect_items_quantity",
  "advertising_items_quantity",
  "organic_units_quantity",
  "organic_units_amount",
  "organic_items_quantity",
  "acos",
  "tacos",
  "sov",
  "cvr",
  "roas"
];

function saoPauloDateOnly(value: unknown) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SAO_PAULO_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}

function shiftIsoDate(date: string, days: number) {
  const parsed = new Date(`${date}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

async function resolveSaleReference(env: Env, reference: string | number) {
  const id = String(reference);

  try {
    const order = await meliGet(env, `/orders/${encodeURIComponent(id)}`);
    if (order?.id) {
      return {
        reference_type: "order",
        pack: order.pack_id ? { id: order.pack_id } : null,
        orders: [order]
      };
    }
  } catch {}

  const pack = await meliGet(env, `/packs/${encodeURIComponent(id)}`);
  const refs = Array.isArray(pack?.orders) ? pack.orders : [];
  const orders = (
    await Promise.all(
      refs.map(async (entry: any) => {
        try {
          return await meliGet(env, `/orders/${encodeURIComponent(String(entry?.id))}`);
        } catch {
          return null;
        }
      })
    )
  ).filter(Boolean);

  if (orders.length === 0) {
    throw new Error("A referencia informada nao retornou nenhuma order acessivel da Stop Kar.");
  }

  return {
    reference_type: "pack",
    pack: {
      id: pack?.id ?? reference,
      status: pack?.status ?? null,
      shipment_id: pack?.shipment?.id ?? null
    },
    orders
  };
}

async function getPadsAdvertiser(env: Env, siteId: string) {
  const data = await meliGet(
    env,
    "/advertising/advertisers",
    { product_id: "PADS" },
    { "Api-Version": "1" }
  );

  const advertisers = Array.isArray(data?.advertisers) ? data.advertisers : [];
  return (
    advertisers.find((entry: any) => String(entry?.site_id || "") === siteId) ??
    advertisers[0] ??
    null
  );
}

function sumAdsMetrics(rows: any[]) {
  const totals: Record<string, number> = {};
  for (const field of PRODUCT_ADS_METRICS) totals[field] = 0;

  for (const row of rows) {
    const metrics = row?.metrics ?? row?.metrics_summary ?? row ?? {};
    for (const field of PRODUCT_ADS_METRICS) {
      const value = Number(metrics?.[field]);
      if (Number.isFinite(value)) totals[field] += value;
    }
  }

  for (const field of PRODUCT_ADS_METRICS) {
    totals[field] = Number(totals[field].toFixed(4));
  }

  return totals;
}

async function getAdsRowsForItemPeriod(
  env: Env,
  siteId: string,
  advertiserId: string | number,
  itemId: string,
  dateFrom: string,
  dateTo: string
) {
  const search = await meliGet(
    env,
    `/advertising/${encodeURIComponent(siteId)}/advertisers/${encodeURIComponent(
      String(advertiserId)
    )}/product_ads/ad_groups/search`,
    { "filters[item_ids]": itemId },
    { "api-version": "2" }
  );

  const adGroups = Array.isArray(search?.results) ? search.results : [];
  const rows: any[] = [];
  const errors: string[] = [];

  for (const group of adGroups) {
    try {
      const data = await meliGet(
        env,
        `/advertising/${encodeURIComponent(siteId)}/product_ads/ad_groups/${encodeURIComponent(
          String(group?.id)
        )}/ads`,
        {
          date_from: dateFrom,
          date_to: dateTo,
          metrics: PRODUCT_ADS_METRICS.join(",")
        },
        { "api-version": "2" }
      );

      const results = Array.isArray(data?.results) ? data.results : [];
      for (const row of results) {
        if (String(row?.item_id || "") === itemId) {
          rows.push({
            ...row,
            ad_group_id: row?.ad_group_id ?? group?.id ?? null,
            campaign_id: row?.campaign_id ?? group?.campaign_id ?? null
          });
        }
      }
    } catch (error) {
      errors.push(
        `ad_group ${String(group?.id ?? "")}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return {
    ad_groups: adGroups.map((group: any) => ({
      id: group?.id ?? null,
      campaign_id: group?.campaign_id ?? null,
      status: group?.status ?? null,
      ad_group_type: group?.ad_group_type ?? null,
      ad_group_external_id: group?.ad_group_external_id ?? null
    })),
    rows,
    metrics: sumAdsMetrics(rows),
    errors
  };
}

async function countItemOrdersOnDate(env: Env, sellerId: string | number, itemId: string, date: string) {
  const results: any[] = [];
  let offset = 0;
  const limit = 50;
  let total = 0;

  for (let page = 0; page < 10; page += 1) {
    const data = await meliGet(env, "/orders/search", {
      seller: String(sellerId),
      "order.date_closed.from": `${date}T00:00:00-03:00`,
      "order.date_closed.to": `${date}T23:59:59-03:00`,
      "order.status": "paid",
      sort: "date_desc",
      limit: String(limit),
      offset: String(offset)
    });

    const pageResults = Array.isArray(data?.results) ? data.results : [];
    results.push(...pageResults);
    total = Number(data?.paging?.total ?? results.length);
    offset += limit;
    if (results.length >= total || pageResults.length === 0) break;
  }

  let ordersWithItem = 0;
  let units = 0;
  let amount = 0;

  for (const order of results) {
    const matching = Array.isArray(order?.order_items)
      ? order.order_items.filter((entry: any) => String(entry?.item?.id || "") === itemId)
      : [];
    if (matching.length > 0) ordersWithItem += 1;
    for (const entry of matching) {
      const quantity = Number(entry?.quantity ?? 0);
      const unitPrice = Number(entry?.unit_price ?? 0);
      units += Number.isFinite(quantity) ? quantity : 0;
      amount += Number.isFinite(quantity * unitPrice) ? quantity * unitPrice : 0;
    }
  }

  return {
    orders_with_item: ordersWithItem,
    units: Number(units.toFixed(4)),
    amount: Number(amount.toFixed(2)),
    orders_scanned: results.length,
    total_orders_day: total,
    scan_truncated: results.length < total
  };
}


const ADS_CAMPAIGN_METRICS = [
  "clicks",
  "prints",
  "ctr",
  "cost",
  "cpc",
  "acos",
  "organic_units_quantity",
  "organic_units_amount",
  "organic_items_quantity",
  "direct_items_quantity",
  "indirect_items_quantity",
  "advertising_items_quantity",
  "cvr",
  "roas",
  "sov",
  "direct_units_quantity",
  "indirect_units_quantity",
  "units_quantity",
  "direct_amount",
  "indirect_amount",
  "total_amount"
].join(",");

const ADS_AD_GROUP_METRICS = [
  "CLICKS",
  "PRINTS",
  "COST",
  "CPC",
  "CTR",
  "DIRECT_AMOUNT",
  "INDIRECT_AMOUNT",
  "TOTAL_AMOUNT",
  "DIRECT_UNITS_QUANTITY",
  "INDIRECT_UNITS_QUANTITY",
  "UNITS_QUANTITY",
  "DIRECT_ITEMS_QUANTITY",
  "INDIRECT_ITEMS_QUANTITY",
  "ADVERTISING_ITEMS_QUANTITY",
  "ORGANIC_UNITS_QUANTITY",
  "ORGANIC_UNITS_AMOUNT",
  "ORGANIC_ITEMS_QUANTITY",
  "ACOS",
  "TACOS",
  "SOV",
  "CVR",
  "ROAS"
].join(",");

async function getProductAdsAdvertiser(env: Env) {
  let data: any;
  try {
    data = await meliGet(
      env,
      "/advertising/advertisers",
      { product_id: "PADS" },
      { "Api-Version": "1" }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Nao foi possivel acessar Mercado Ads Product Ads. Confirme que o aplicativo do Mercado Livre tem a permissao funcional Publicidade e, se a permissao tiver sido adicionada agora, autorize novamente a conta em /oauth/start. Detalhe: ${message}`
    );
  }

  const advertisers = Array.isArray(data?.advertisers) ? data.advertisers : [];
  if (advertisers.length === 0) {
    throw new Error(
      "A conta autorizada nao retornou advertiser de Product Ads (PADS). Confirme que a conta possui Mercado Ads ativo e que o aplicativo tem permissao Publicidade."
    );
  }

  const me = await meliGet(env, "/users/me");
  const sellerSiteId = String(me?.site_id || "MLB");
  const advertiser =
    advertisers.find((entry: any) => String(entry?.site_id || "") === sellerSiteId) ||
    advertisers[0];

  return {
    advertiser_id: advertiser?.advertiser_id,
    site_id: String(advertiser?.site_id || sellerSiteId),
    advertiser_name: advertiser?.advertiser_name ?? null,
    raw: advertiser
  };
}


function adsWritesEnabled(env: Env) {
  return String(env.ADS_WRITES_ENABLED || "").toLowerCase() === "true";
}

function requireAdsWritesEnabled(env: Env) {
  if (!adsWritesEnabled(env)) {
    throw new Error(
      "A escrita de Product Ads esta bloqueada pelo servidor. Defina ADS_WRITES_ENABLED=true somente depois de validar a integracao de teste."
    );
  }
}

function campaignAgeHours(campaign: any) {
  if (!campaign?.date_created) return null;
  const created = new Date(campaign.date_created).getTime();
  if (!Number.isFinite(created)) return null;
  return Math.max(0, (Date.now() - created) / 3_600_000);
}

async function getProductAdsCampaign(env: Env, advertiser: any, campaignId: string | number) {
  const data = await meliGet(
    env,
    `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
      String(advertiser.advertiser_id)
    )}/product_ads/campaigns/search`,
    {
      "filters[campaign_ids]": String(campaignId),
      limit: "20"
    },
    { "api-version": "2" }
  );

  const rows = Array.isArray(data?.results) ? data.results : [];
  return rows.find((row: any) => String(row?.id) === String(campaignId)) ?? null;
}

async function getProductAdsAdGroupsForItem(env: Env, advertiser: any, itemId: string) {
  const data = await meliGet(
    env,
    `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
      String(advertiser.advertiser_id)
    )}/product_ads/ad_groups/search`,
    {
      "filters[item_ids]": itemId,
      limit: "50"
    },
    { "api-version": "2" }
  );

  return Array.isArray(data?.results) ? data.results : [];
}

async function recordAdsAudit(env: Env, entry: Record<string, unknown>) {
  if (!env.MELI_TOKENS) return null;
  const timestamp = new Date().toISOString();
  const id = crypto.randomUUID();
  const key = `ads:audit:${timestamp}:${id}`;
  await env.MELI_TOKENS.put(
    key,
    JSON.stringify({
      id,
      timestamp,
      ...entry
    }),
    { expirationTtl: 60 * 60 * 24 * 180 }
  );
  return id;
}

const MLB_ID = /^MLB\d+$/;
const MLBU_ID = /^MLBU\d+$/;

async function resolveTitleItems(env: Env, itemId: string, sellerId: string): Promise<string[]> {
  if (MLB_ID.test(itemId)) return [itemId];

  // The official seller search returns the items for one User Product.
  const results: string[] = [];
  const limit = 100;
  for (let offset = 0; offset < 1000; offset += limit) {
    const page = await meliGet(
      env,
      `/users/${encodeURIComponent(sellerId)}/items/search`,
      { user_product_id: itemId, limit: String(limit), offset: String(offset) }
    );
    if (String(page?.seller_id) !== sellerId || !Array.isArray(page?.results)) {
      throw new Error("A busca do User Product nao confirmou a conta vendedora.");
    }
    const ids = page.results.map(String);
    if (ids.some((id: string) => !MLB_ID.test(id))) {
      throw new Error("A busca do User Product retornou um codigo de anuncio invalido.");
    }
    results.push(...ids);
    const total = Number(page?.paging?.total);
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error("A busca do User Product nao informou a quantidade total de anuncios.");
    }
    if (offset + ids.length >= total) return [...new Set(results)];
    if (ids.length === 0) throw new Error("A busca do User Product parou antes de listar todos os anuncios.");
  }
  throw new Error("User Product com mais de 1000 anuncios; resolucao incompleta e bloqueada.");
}

async function putItemTitle(env: Env, mlbId: string, title: string): Promise<any> {
  const url = `${MELI_API}/items/${encodeURIComponent(mlbId)}`;
  const send = (token: string) => fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ title })
  });
  let response = await send(await getAccessToken(env));
  if (response.status === 401) response = await send((await refreshToken(env)).access_token);
  const data = await parseApiResponse(response);
  if (!response.ok) {
    const message = data && typeof data === "object"
      ? data.message || data.error || JSON.stringify(data)
      : String(data);
    throw new Error(`Mercado Livre API ${response.status}: ${message}`);
  }
  return data;
}

// Os relatorios de faturamento podem retornar HTTP 206 (resposta incompleta).
// O meliGet generico considera 206 como OK; por isso usamos um leitor
// especifico de billing e NUNCA marcamos dados parciais como completos.
async function meliBillingRead(
  env: Env,
  path: string,
  params: Record<string, string | undefined> = {},
  extraHeaders: Record<string, string> = {}
): Promise<any> {
  if (!path.startsWith("/billing/integration/") || path.includes("..")) {
    throw new Error("A consulta de faturamento nao permite esta rota.");
  }
  const url = new URL(path, MELI_API);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }
  const makeRequest = (access: string) => fetch(url.toString(), {
    method: "GET", headers: { Authorization: `Bearer ${access}`, Accept: "application/json", ...extraHeaders }
  });
  let response = await makeRequest(await getAccessToken(env));
  if (response.status === 401) response = await makeRequest((await refreshToken(env)).access_token);
  if (response.status === 206) {
    throw new Error("Mercado Livre API 206: faturamento parcial. Nao conciliar esta pagina; repetir em outra atualizacao.");
  }
  const data = await parseApiResponse(response);
  if (!response.ok) {
    const errorText = data && typeof data === "object"
      ? String(data.message || data.error || "resposta sem detalhes") : String(data);
    throw new Error(`Mercado Livre Billing API ${response.status}: ${errorText.slice(0, 240)}`);
  }
  return data;
}

async function recordTitleAudit(env: Env, id: string, phase: "before" | "after", entry: Record<string, unknown>) {
  if (!env.MELI_TOKENS) throw new Error("KV MELI_TOKENS necessaria para auditoria de titulos.");
  await env.MELI_TOKENS.put(`items:title:audit:${id}:${phase}`, JSON.stringify(entry));
}

function createServer(env: Env) {
  const server = new McpServer({
    name: "Stop Kar Mercado Livre",
    version: SERVER_VERSION
  });

  registerShippingBillingTools(server, (path, params, headers) => path.startsWith("/billing/integration/")
    ? meliBillingRead(env, path, params, headers) : meliGet(env, path, params, headers));

  registerOfficialStoreTools(server, {
    read: (path, params) => meliGet(env, path, params),
    write: (path, body) => meliWrite(env, "PUT", path, body),
    requireWritesEnabled: () => requireListingWritesEnabled(env),
    audit: (prefix, entry) => recordOperationAudit(env, prefix, entry)
  });


  // Official listing diagnostics. Never infer a clean listing from an unavailable API.
  const diagnosticRead = async (path: string, params: Record<string, string | undefined> = {}) => {
    try {
      const data = await meliGet(env, path, params);
      return { disponivel: true as const, dados: data };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/\b(400|401|403|404|405|429|500|502|503|504)\b/)?.[1] ?? null;
      return { disponivel: false as const, codigo_http: code, erro: "Consulta oficial indisponivel; nao significa ausencia de sinalizacao." };
    }
  };

  server.registerTool(
    "consultar_sinalizacoes_anuncios",
    {
      description: "Consulta sinalizacoes oficiais de anuncios da conta Stop Kar: status, substatus, tags, alertas de qualidade e acoes pendentes (/item/ID/performance), ultima moderacao e historico de infracoes por item. Inclui medidas declaradas e medidas da plataforma, sem confundir ausencia de dados com ausencia de alerta. Aceita ate 10 MLBs ou pagina da conta inteira. Somente leitura.",
      inputSchema: {
        item_ids: z.array(z.string().regex(/^MLB\d+$/)).min(1).max(10).optional(),
        status: z.enum(["all", "active", "paused", "pending", "closed"]).optional().default("all"),
        offset: z.number().int().min(0).optional().default(0),
        limite: z.number().int().min(1).max(10).optional().default(5)
      }
    },
    async ({ item_ids, status, offset, limite }) => {
      const me = await meliGet(env, "/users/me");
      const seller = String(me?.id ?? "");
      if (!/^\d+$/.test(seller)) throw new Error("Conta vendedora nao confirmada.");
      let ids: string[] = [];
      let total: number | null = null;
      let nextOffset: number | null = null;
      if (item_ids?.length) {
        ids = [...new Set(item_ids)];
      } else {
        const page = await meliGet(env, "/users/" + seller + "/items/search", {
          ...(status === "all" ? {} : { status }), limit: String(limite), offset: String(offset)
        });
        if (!Array.isArray(page?.results)) throw new Error("Busca de anuncios nao retornou resultados validos.");
        ids = page.results.map(String).filter((id: string) => /^MLB\d+$/.test(id));
        total = typeof page?.paging?.total === "number" ? page.paging.total : null;
        const next = offset + page.results.length;
        nextOffset = page.results.length > 0 && (total === null ? page.results.length === limite : next < total) ? next : null;
      }
      const itens: any[] = [];
      for (let i = 0; i < ids.length; i += 2) {
        const rows = await Promise.all(ids.slice(i, i + 2).map(async id => {
          const itemResult = await diagnosticRead("/items/" + id, { include_attributes: "all", include_internal_attributes: "true" });
          if (!itemResult.disponivel) return { item_id: id, consulta_item: itemResult };
          const item = itemResult.dados;
          if (String(item?.seller_id ?? "") !== seller) return { item_id: id, erro: "Anuncio nao pertence a conta autorizada ou propriedade nao confirmada." };
          const [performance, moderacao, infracoes] = await Promise.all([
            diagnosticRead("/item/" + id + "/performance"),
            diagnosticRead("/moderations/last_moderation/" + id + "-ITM", { language: "PT" }),
            diagnosticRead("/moderations/infractions/" + seller, { related_item_id: id, element_type: "ITM", language: "PT", limit: "20", offset: "0" })
          ]);
          const attrs = Array.isArray(item.attributes) ? item.attributes : [];
          const medidas = attrs.filter((a: any) => /^(SELLER_PACKAGE_|PACKAGE_)/.test(String(a?.id ?? "")))
            .map((a: any) => ({ id: a.id, valor: a.value_name ?? null, estrutura: a.value_struct ?? null }));
          return {
            item_id: id, titulo: item.title ?? null, sku: getSellerSku(item),
            status: item.status ?? null, sub_status: item.sub_status ?? [], tags: item.tags ?? [],
            avisos_item: item.warnings ?? null,
            envio: { logistica: item.shipping?.logistic_type ?? null, tags: item.shipping?.tags ?? [], dimensoes: item.shipping?.dimensions ?? null, atributos_embalagem: medidas },
            performance, moderacao, infracoes,
            aviso: "Infracoes sao historicas; performance inclui objetivos concluidos e pendentes. A API pode nao expor todos os alertas exclusivos do painel, inclusive medidas incorretas. Ausencia de um alerta nao prova resolucao."
          };
        }));
        itens.push(...rows);
      }
      return textResult({
        somente_leitura: true, conta_vendedora: seller, total_anuncios_busca: total,
        proximo_offset: nextOffset, consultados: itens.length, itens,
        cobertura_painel: "parcial: nao garante equivalencia com a lista de sinalizados do painel"
      });
    }
  );

  server.registerTool(
    "listar_infracoes_anuncios",
    {
      description: "Lista o historico oficial de infracoes de anuncios da conta Stop Kar, com motivos, solucoes e paginacao. Nao confunde infracao historica com alerta ativo. Somente leitura.",
      inputSchema: {
        data_inicial: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        data_final: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        offset: z.number().int().min(0).optional().default(0),
        limite: z.number().int().min(1).max(50).optional().default(20)
      }
    },
    async ({ data_inicial, data_final, offset, limite }) => {
      const me = await meliGet(env, "/users/me");
      const seller = String(me?.id ?? "");
      if (!/^\d+$/.test(seller)) throw new Error("Conta vendedora nao confirmada.");
      const resultado = await diagnosticRead("/moderations/infractions/" + seller, {
        element_type: "ITM", language: "PT", date_created_since: data_inicial,
        date_created_to: data_final, limit: String(limite), offset: String(offset)
      });
      return textResult({ somente_leitura: true, conta_vendedora: seller, offset, limite, resultado,
        aviso: "Historico oficial; nao representa necessariamente alertas ativos ou a totalidade do painel." });
    }
  );

  // Compatibilidades de autopecas: somente leitura por padrao e inclusao aditiva,
  // nunca substitui ou elimina compatibilidades previamente cadastradas.
  server.registerTool(
    "consultar_compatibilidades_anuncio",
    {
      description: "Consulta as compatibilidades veiculares informadas no Mercado Livre para um MLB, incluindo a tag incomplete_compatibilities. Somente leitura.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/)
      }
    },
    async ({ item_id }) => {
      const item = await meliGet(env, `/items/${item_id}`);
      const compatibilidades = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      return textResult({
        somente_leitura: true,
        item_id,
        titulo: item?.title ?? null,
        user_product_id: item?.user_product_id ?? null,
        categoria: item?.category_id ?? null,
        incomplete_compatibilities: Array.isArray(item?.tags) && item.tags.includes("incomplete_compatibilities"),
        has_compatibilities: Array.isArray(item?.attributes) && item.attributes.some((a: any) => a?.id === "HAS_COMPATIBILITIES" && (a?.value_id === "242085" || a?.value_name === "Sim")),
        compatibilidades
      });
    }
  );

  // Consulta oficial dos valores de marca, modelo e ano, preservando IDs
  // para evitar nomes que o catalogo nao reconhece.
  server.registerTool(
    "consultar_valores_veiculos_catalogo",
    {
      description: "Consulta valores oficiais de marca, modelo e ano no catalogo brasileiro de veiculos do Mercado Livre. Somente leitura; informe IDs oficiais das etapas anteriores como filtros.",
      inputSchema: {
        atributo: z.enum(["BRAND", "MODEL", "VEHICLE_YEAR", "SHORT_VERSION", "ENGINE"]),
        filtros: z.array(z.object({
          id: z.enum(["BRAND", "MODEL", "VEHICLE_YEAR", "SHORT_VERSION"]),
          value_id: z.string().min(1)
        })).max(4).optional().default([])
      }
    },
    async ({ atributo, filtros }) => {
      const domain = "MLB-CARS_AND_VANS";
      const endpoint = `/catalog_domains/${domain}/attributes/${atributo}/top_values`;
      const resultado = await meliWrite(env, "POST", endpoint, { known_attributes: filtros });
      const valores = Array.isArray(resultado.data) ? resultado.data : [];
      return textResult({
        somente_leitura: true, dominio: domain, atributo, filtros,
        valores: valores.map((v: any) => ({
          value_id: v?.id ?? null,
          value_name: v?.name ?? null,
          quantidade: v?.metric ?? null
        })),
        total_retornado: valores.length
      });
    }
  );

  // Diagnostico: tag de moderacao nao equivale a ausencia de aplicacoes.
  // Desde julho/2026 as compatibilidades CATALOGO podem vir agrupadas por marca.
  server.registerTool(
    "diagnosticar_compatibilidades_anuncio",
    {
      description: "Diagnostica sinalizacao incomplete_compatibilities, separa compatibilidades SELLER/CATALOGO e informa quando a tag persiste apesar de veiculos cadastrados. Somente leitura.",
      inputSchema: { item_id: z.string().regex(/^MLB\d+$/) }
    },
    async ({ item_id }) => {
      const item = await meliGet(env, `/items/${item_id}`);
      const response = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      const products = Array.isArray(response?.products) ? response.products : [];
      const seller = products.filter((p: any) => p?.source === "SELLER" || (!p?.source && p?.catalog_product_id));
      const catalogo = products.filter((p: any) => p?.source === "CATALOGO");
      const catalogCount = catalogo.reduce((sum: number, p: any) => sum + (Number.isFinite(Number(p?.total)) ? Number(p.total) : 0), 0);
      const tag = Array.isArray(item?.tags) && item.tags.includes("incomplete_compatibilities");
      const attr = Array.isArray(item?.attributes) ? item.attributes.find((a: any) => a?.id === "HAS_COMPATIBILITIES") : null;
      const hasAttr = attr?.value_id === "242085" || ["sim", "sí", "yes"].includes(String(attr?.value_name || "").toLowerCase());
      const total = seller.length + catalogCount;
      const situacao = !tag ? "sem_tag_incomplete_compatibilities" :
        total > 0 ? "tag_persiste_com_veiculos_cadastrados" : "sem_veiculos_visiveis_verificar_cadastro";
      return textResult({
        somente_leitura: true, item_id, titulo: item?.title ?? null,
        user_product_id: item?.user_product_id ?? null,
        categoria: item?.category_id ?? null, status: item?.status ?? null,
        incomplete_compatibilities: tag, atributo_has_compatibilities: hasAttr,
        quantidade_seller_visivel: seller.length,
        quantidade_catalogo_resumida: catalogCount,
        total_visivel_ou_resumido: total, situacao,
        aviso: total > 0 && tag
          ? "Existem aplicacoes cadastradas, mas a tag persiste. Nao adicionar veiculos sem conferir a aplicacao real. Conferir a sinalizacao e o cadastro na plataforma."
          : "Verificar veiculos, versoes, anos e posicao antes de propor alteracoes.",
        aplicacoes_seller: seller.map((p: any) => ({
          id: p?.catalog_product_id ?? null,
          veiculo: p?.catalog_product_name ?? null,
          source: p?.source ?? "SELLER"
        })),
        marcas_catalogo_resumidas: catalogo.map((p: any) => ({
          marca: p?.catalog_product_name ?? null, total: p?.total ?? null
        }))
      });
    }
  );

  // A API tambem aceita familias por dominio, nao apenas IDs individuais.
  // Nenhum atributo ou ano e inferido automaticamente.
  server.registerTool(
    "adicionar_compatibilidades_por_dominio",
    {
      description: "Simula ou adiciona familias de veiculos com dominio e atributos oficiais confirmados (marca, modelo, ano, etc.). Nunca remove existentes e exige aprovacao explicita.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/),
        familias: z.array(z.object({
          domain_id: z.string().regex(/^MLB-[A-Z0-9_]+$/),
          attributes: z.array(z.object({
            id: z.string().regex(/^[A-Z0-9_]+$/),
            value_id: z.string().min(1).optional(),
            value_name: z.string().min(1).optional()
          }).refine((a) => Boolean(a.value_id || a.value_name), "Informe value_id ou value_name")).min(2).max(15)
        })).min(1).max(10),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, familias, confirmar, motivo }) => {
      const item = await meliGet(env, `/items/${item_id}`);
      const token = await loadToken(env);
      const podeEditarCompatibilidade = item?.status === "active" || (item?.status === "under_review" && Array.isArray(item?.sub_status) && item.sub_status.includes("waiting_for_patch"));
      if (item?.id !== item_id || !podeEditarCompatibilidade) throw new Error("Anuncio inexistente ou status indisponivel para corrigir compatibilidade.");
      if (!token?.user_id || Number(item.seller_id) !== Number(token.user_id)) throw new Error("Anuncio nao pertence a conta autenticada.");
      const antes = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      const userProductId = String(item?.user_product_id || "");
      if (!/^MLBU\d+$/.test(userProductId)) {
        throw new Error("Anuncio sem User Product valido; verificar tipo de anuncio antes do cadastro.");
      }
      // As consultas de veiculos por valor_name podem retornar zero indevidamente.
      // Exigimos identificadores oficiais obtidos de top_values antes de gravar.
      for (const [indice, familia] of familias.entries()) {
        const attrs = familia.attributes;
        for (const required of ["BRAND", "MODEL", "VEHICLE_YEAR"]) {
          const match = attrs.find((a) => (a.id === "YEAR" ? "VEHICLE_YEAR" : a.id) === required);
          if (!match?.value_id) {
            throw new Error("Familia " + (indice + 1) + ": falta ID oficial para " + required + ". Use consultar_valores_veiculos_catalogo para obter os IDs antes de simular ou gravar.");
          }
        }
      }
      const domains = [...new Set(familias.map((f) => f.domain_id))];
      if (domains.length !== 1) throw new Error("Todas as familias do lote precisam usar o mesmo dominio.");
      const compatibilityDomain = domains[0];
      const payload = {
        domain_id: compatibilityDomain,
        category_id: String(item.category_id),
        products_families: familias.map((f) => ({
          domain_id: compatibilityDomain,
          creation_source: "ITEM_SUGGESTIONS",
          attributes: f.attributes.map((a) => ({
            ...a,
            id: a.id === "YEAR" ? "VEHICLE_YEAR" : a.id
          }))
        }))
      };
      // A API aceita no maximo 200 veiculos por chamada. Validar primeiro
      // cada familia de atributos, sem qualquer alteracao do anuncio.
      const contagens: Array<{ familia: number; quantidade: number }> = [];
      let totalPrevisto = 0;
      for (let i = 0; i < payload.products_families.length; i += 1) {
        const familia = payload.products_families[i];
        const consulta = await meliWrite(
          env, "POST", "/catalog_compatibilities/products_search/count_family_products",
          { domain_id: compatibilityDomain, attributes: familia.attributes }
        );
        const quantidade = Number(consulta.data?.count);
        if (!Number.isInteger(quantidade) || quantidade < 0) {
          throw new Error("Catalogo nao retornou contagem confiavel para a familia " + (i + 1));
        }
        if (quantidade === 0) {
          throw new Error("Nenhuma versao encontrada para familia " + (i + 1) + "; confira os nomes e anos.");
        }
        contagens.push({ familia: i + 1, quantidade });
        totalPrevisto += quantidade;
      }
      if (totalPrevisto > 200) {
        throw new Error("Lote ultrapassa 200 veiculos (" + totalPrevisto + "). Divida por ano/modelo para evitar erro ou inclusao excessiva.");
      }
      if (!confirmar) return textResult({
        acao: "simulacao", somente_leitura: true, item_id,
        titulo: item.title, familias_propostas: payload.products_families,
        contagens, total_previsto: totalPrevisto, user_product_id: userProductId,
        compatibilidades_antes: antes,
        aviso: "Familias por dominio podem abranger muitas versoes. Verifique marca, modelo, ano, motorizacao, lado e posicao antes de confirmar. Nao houve escrita."
      });
      if (env.LISTING_WRITES_ENABLED !== "true") throw new Error("LISTING_WRITES_ENABLED nao habilitado.");
      if (!motivo || motivo.trim().length < 10) throw new Error("Motivo de aprovacao explicita obrigatorio (minimo 10 caracteres).");
      const escrita = await meliWrite(env, "POST", `/user-products/${userProductId}/compatibilities`, payload);
      const depois = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      const itemDepois = await meliGet(env, `/items/${item_id}`);
      return textResult({
        acao: "gravado", item_id, motivo,
        payload_enviado: payload, resposta_mercado_livre: escrita.data,
        compatibilidades_antes: antes, compatibilidades_depois: depois,
        incomplete_compatibilities_depois: Array.isArray(itemDepois?.tags) && itemDepois.tags.includes("incomplete_compatibilities")
      });
    }
  );

  server.registerTool(
    "adicionar_compatibilidades_anuncio",
    {
      description: "Pre-visualiza ou adiciona, sem remover as existentes, IDs oficiais de veiculos do catalogo Mercado Livre a um anuncio. Exige confirmacao explicita e justificativa para gravar. Nunca infere veiculos a partir de um ano ou titulo.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/),
        product_ids: z.array(z.string().regex(/^MLB\d+$/)).min(1).max(200),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, product_ids, confirmar, motivo }) => {
      const ids = [...new Set(product_ids)];
      if (ids.length !== product_ids.length) {
        throw new Error("IDs duplicados: informe somente uma vez cada veiculo.");
      }
      const item = await meliGet(env, `/items/${item_id}`);
      const podeEditarCompatibilidade = item?.status === "active" || (item?.status === "under_review" && Array.isArray(item?.sub_status) && item.sub_status.includes("waiting_for_patch"));
      if (!item || item.id !== item_id || !podeEditarCompatibilidade) {
        throw new Error("Anuncio inexistente ou status indisponivel para corrigir compatibilidade.");
      }
      const token = await loadToken(env);
      if (!token?.user_id || Number(item.seller_id) !== Number(token.user_id)) {
        throw new Error("Anuncio nao pertence ao vendedor autenticado.");
      }
      const antes = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      const userProductId = String(item.user_product_id ?? "");
      if (!/^MLBU\d+$/.test(userProductId)) {
        throw new Error("Anuncio sem User Product valido para compatibilidades individuais.");
      }
      const payload = {
        domain_id: "MLB-CARS_AND_VANS",
        category_id: item.category_id,
        products: ids.map((id) => ({ id, creation_source: "ITEM_SUGGESTIONS" }))
      };
      if (!confirmar) {
        return textResult({
          acao: "simulacao",
          somente_leitura: true,
          item_id,
          titulo: item.title,
          existing_compatibilities: antes,
          novos_ids: ids,
          aviso: "Somente confirme apos conferir que cada ID representa veiculo/versao/ano realmente compativel. Nenhuma alteracao foi feita."
        });
      }
      if (env.LISTING_WRITES_ENABLED !== "true") {
        throw new Error("LISTING_WRITES_ENABLED nao habilitado. Inclusao bloqueada.");
      }
      if (!motivo || motivo.trim().length < 10) {
        throw new Error("Para gravar, informe motivo explicito com pelo menos 10 caracteres.");
      }
      const escrita = await meliWrite(env, "POST", `/user-products/${userProductId}/compatibilities`, payload);
      const depois = await meliGet(env, `/items/${item_id}/compatibilities`, { extended: "true" });
      const itemDepois = await meliGet(env, `/items/${item_id}`);
      return textResult({
        acao: "gravado",
        item_id,
        motivo,
        ids_enviados: ids,
        resposta_mercado_livre: escrita.data,
        endpoint: escrita.path_used,
        compatibilidades_antes: antes,
        compatibilidades_depois: depois,
        incomplete_compatibilities_depois: Array.isArray(itemDepois?.tags) && itemDepois.tags.includes("incomplete_compatibilities")
      });
    }
  );

  server.registerTool(
    "consultar_produto_tray",
    {
      description:
        "Consulta produto da loja Tray autorizada da Stop Kar por ID, SKU/referencia ou nome. Retorna preco de custo (cost_price), preco de venda, estoque, peso e dimensoes quando disponiveis. Somente leitura.",
      inputSchema: {
        produto_id: z
          .union([z.string().min(1), z.number().int().positive()])
          .optional()
          .describe("ID interno do produto na Tray."),
        sku: z
          .string()
          .min(1)
          .optional()
          .describe("SKU/referencia do produto na Tray."),
        nome: z
          .string()
          .min(1)
          .optional()
          .describe("Nome do produto para busca na Tray."),
        limite: z.number().int().min(1).max(20).optional().default(10)
      }
    },
    async ({ produto_id, sku, nome, limite }) => {
      const filtrosInformados = [produto_id !== undefined, Boolean(sku), Boolean(nome)].filter(Boolean).length;
      if (filtrosInformados !== 1) {
        throw new Error("Informe exatamente um filtro: produto_id, sku ou nome.");
      }

      const data = await trayGet(env, "products", {
        id: produto_id !== undefined ? String(produto_id) : undefined,
        reference: sku?.trim(),
        name: nome?.trim(),
        limit: String(limite ?? 10)
      });

      const rows = trayProductRows(data);
      const produtos = rows.map((row: any) => {
        const p = trayProductObject(row);
        const variants = Array.isArray(p?.Variants)
          ? p.Variants
          : Array.isArray(p?.variants)
            ? p.variants
            : Array.isArray(p?.Variant)
              ? p.Variant
              : [];

        return {
          id: p?.id ?? null,
          nome: p?.name ?? p?.title ?? null,
          sku_referencia: p?.reference ?? null,
          ean: p?.ean ?? null,
          preco_venda: p?.price ?? null,
          preco_custo: p?.cost_price ?? null,
          preco_promocional: p?.promotional_price ?? null,
          estoque: p?.stock ?? null,
          peso: p?.weight ?? null,
          comprimento: p?.length ?? null,
          largura: p?.width ?? null,
          altura: p?.height ?? null,
          marca: p?.brand ?? null,
          modelo: p?.model ?? null,
          variacoes: variants.map((variantRow: any) => {
            const v = variantRow?.Variant ?? variantRow?.variant ?? variantRow ?? {};
            return {
              id: v?.id ?? null,
              referencia: v?.reference ?? null,
              preco_venda: v?.price ?? null,
              preco_custo: v?.cost_price ?? null,
              estoque: v?.stock ?? null,
              peso: v?.weight ?? null,
              comprimento: v?.length ?? null,
              largura: v?.width ?? null,
              altura: v?.height ?? null
            };
          })
        };
      });

      return textResult({
        fonte: "Tray",
        somente_leitura: true,
        total_retornado: produtos.length,
        paging: data?.paging ?? null,
        produtos
      });
    }
  );


  // Atualiza exclusivamente medidas logísticas da Tray, com prévia e conferência.
  server.registerTool(
    "atualizar_medidas_produtos_tray",
    {
      description: "Simula ou atualiza peso e dimensões de até 25 produtos da Tray. Confere IDs, impede mudanças de preço e estoque, exige confirmação e TRAY_WRITES_ENABLED=true. Produtos com variações são bloqueados.",
      inputSchema: {
        produto_ids: z.array(z.union([z.string().regex(/^\d+$/), z.number().int().positive()])).min(1).max(25),
        comprimento: z.number().positive().max(300),
        largura: z.number().positive().max(300),
        altura: z.number().positive().max(300),
        peso: z.number().positive().max(50000).describe("Peso em gramas"),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().min(10).max(300).optional()
      }
    },
    async ({ produto_ids, comprimento, largura, altura, peso, confirmar, motivo }) => {
      const ids = produto_ids.map(String);
      if (new Set(ids).size !== ids.length) throw new Error("Há IDs de produtos repetidos.");
      if (confirmar && !motivo) throw new Error("Informe um motivo para gravar.");
      const desired = { length: comprimento, width: largura, height: altura, weight: peso };
      const products = [];
      for (const id of ids) {
        const data = await trayGet(env, "products", { id, limit: "5" });
        const matched = trayProductRows(data).map(trayProductObject).filter((p: any) => String(p.id) === id);
        if (matched.length !== 1) throw new Error(`Produto Tray ${id} ausente ou ambiguo; nada foi gravado.`);
        const p = matched[0];
        const variants = p?.Variants ?? p?.variants ?? p?.Variant ?? [];
        if ((Array.isArray(variants) && variants.length > 0) || Number(p.has_variation ?? 0) === 1) {
          throw new Error(`Produto Tray ${id} possui variacoes; operacao bloqueada.`);
        }
        products.push({
          id,
          nome: p.name ?? p.title ?? null,
          antes: { length: p.length, width: p.width, height: p.height, weight: p.weight },
          depois: desired
        });
      }
      if (!confirmar) return textResult({ acao: "simulacao", somente_leitura: true, produtos: products, gravacao_habilitada: env.TRAY_WRITES_ENABLED === "true" });
      if (env.TRAY_WRITES_ENABLED !== "true") throw new Error("Escrita na Tray desabilitada. Configure TRAY_WRITES_ENABLED=true depois de validar a integracao.");
      const resultados = [];
      for (const product of products) {
        try {
          const response = await trayPutProductMeasurements(env, product.id, desired);
          const check = await trayGet(env, "products", { id: product.id, limit: "5" });
          const found = trayProductRows(check).map(trayProductObject).find((p: any) => String(p.id) === product.id);
          const confirmado = Boolean(found) && Object.entries(desired).every(([k, v]) => Number(found[k]) === v);
          resultados.push({ id: product.id, nome: product.nome, confirmado, retorno: response?.message ?? null });
          if (!confirmado) break;
        } catch (error) {
          resultados.push({ id: product.id, confirmado: false, erro: error instanceof Error ? error.message : String(error) });
          break;
        }
      }
      return textResult({ acao: "atualizacao_tray", motivo, produtos: products, resultados, alerta: resultados.length < products.length ? "Processamento interrompido; os produtos restantes nao foram alterados." : null });
    }
  );


  // Preco base Tray: alteracao pontual sem afetar custo, estoque ou promocoes.
  server.registerTool(
    "atualizar_preco_base_produto_tray",
    {
      description: "Simula ou atualiza o preco base de venda de um produto Tray pelo ID interno. Mantem custo, estoque e preco promocional intactos. Exige autorizacao de escrita, motivo, confirmacao e conferencia apos salvar.",
      inputSchema: {
        produto_id: z.union([z.string().regex(/^\d+$/), z.number().int().positive()]),
        novo_preco_base: z.number().positive().max(1000000),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().min(10).max(300).optional()
      }
    },
    async ({ produto_id, novo_preco_base, confirmar, motivo }) => {
      const id = String(produto_id);
      const value = Number(novo_preco_base.toFixed(2));
      if (value !== novo_preco_base) throw new Error("Informe o preco em reais com no maximo duas casas decimais.");
      const beforeResponse = await trayGet(env, "products", { id, limit: "5" });
      const rows = trayProductRows(beforeResponse).map(trayProductObject).filter((p: any) => String(p?.id) === id);
      if (rows.length !== 1) throw new Error("Produto Tray ausente ou ambiguo; nao foi alterado.");
      const p = rows[0];
      const variants = p?.Variants ?? p?.variants ?? p?.Variant ?? [];
      if ((Array.isArray(variants) && variants.length > 0) || Number(p.has_variation ?? 0) === 1) {
        throw new Error("Produto com variacoes: alteracao de preco base bloqueada para evitar divergencias.");
      }
      const antes = { price: p?.price, promotional_price: p?.promotional_price, cost_price: p?.cost_price, stock: p?.stock };
      const previa = { id, nome: p.name ?? p.title ?? null, antes, novo_preco_base: value };
      if (!confirmar) return textResult({ acao: "simulacao", somente_leitura: true, produto: previa, gravacao_habilitada: env.TRAY_WRITES_ENABLED === "true" });
      if (!motivo) throw new Error("Motivo obrigatorio para alterar preco base.");
      if (env.TRAY_WRITES_ENABLED !== "true") throw new Error("Escrita Tray desabilitada; configure TRAY_WRITES_ENABLED=true apos testes.");
      await trayPutProductFields(env, id, { price: value });
      const afterResponse = await trayGet(env, "products", { id, limit: "5" });
      const found = trayProductRows(afterResponse).map(trayProductObject).find((p: any) => String(p?.id) === id);
      const confirmPrice = Boolean(found) && Number(found.price) === value;
      const unchanged = Boolean(found) && ["cost_price", "stock", "promotional_price"].every(k => String(found[k] ?? "") === String((antes as any)[k] ?? ""));
      return textResult({ acao: confirmPrice && unchanged ? "gravado_e_confirmado" : "gravado_com_verificacao_pendente", produto_id: id, motivo, antes, depois: found ? { price: found.price, promotional_price: found.promotional_price, cost_price: found.cost_price, stock: found.stock } : null, preco_confirmado: confirmPrice, campos_preservados: unchanged });
    }
  );

  server.registerTool(
    "consultar_conta",
    {
      description:
        "Consulta a conta Mercado Livre autorizada da Stop Kar. Retorna somente dados operacionais basicos, sem endereco ou documentos.",
      inputSchema: {}
    },
    async () => {
      const me = await meliGet(env, "/users/me");
      return textResult({
        integration_version: SERVER_VERSION,
        id: me.id,
        nickname: me.nickname,
        country_id: me.country_id,
        site_id: me.site_id,
        user_type: me.user_type,
        points: me.points,
        seller_reputation: me.seller_reputation
      });
    }
  );

  server.registerTool(
    "buscar_anuncio",
    {
      description:
        "Busca anuncio da Stop Kar por MLB ou User Product MLBU e retorna preco, estoque, vendas, SKU, status, logistica e variacoes.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB ou MLBU, por exemplo MLB1234567890 ou MLBU1234567890")
      }
    },
    async ({ item_id }) => {
      const resolved = await resolveListingReference(env, item_id);
      if (resolved.reference_type === "item") {
        return textResult(compactItem(resolved.items[0]));
      }

      return textResult({
        reference_type: resolved.reference_type,
        user_product_id: resolved.user_product_id,
        total_items: resolved.items.length,
        erros_detalhes: resolved.errors.slice(0, 5),
        items: resolved.items.map((item: any) => compactItem(item))
      });
    }
  );


  server.registerTool(
    "criar_anuncio_user_product",
    {
      description:
        "Pre-visualiza ou cria uma nova condicao de venda (MLB) vinculada a um User Product existente. Herda titulo, atributos, fotos e estoque do User Product. Pode exigir que o novo anuncio use Mercado Envios Full e pausa automaticamente a nova condicao se a verificacao pos-criacao nao confirmar Full.",
      inputSchema: {
        user_product_id: z.string().regex(/^MLBU\d+$/),
        preco: z.number().positive(),
        listing_type_id: z.enum(["gold_special", "gold_pro"]).optional().default("gold_special"),
        item_origem_id: z.string().regex(/^MLB\d+$/).optional(),
        free_shipping: z.boolean().optional(),
        exigir_full: z.boolean().optional().default(true),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({
      user_product_id,
      preco,
      listing_type_id,
      item_origem_id,
      free_shipping,
      exigir_full,
      confirmar,
      motivo
    }) => {
      const independentPrefix = "TESTE_INDEPENDENTE|family_name=";
      if (motivo?.startsWith(independentPrefix)) {
        if (!item_origem_id) {
          throw new Error("O teste independente exige item_origem_id.");
        }

        const familyName = motivo.slice(independentPrefix.length).trim();
        if (familyName.length < 3 || familyName.length > 60) {
          throw new Error("family_name do teste deve ter entre 3 e 60 caracteres.");
        }

        const sourceRaw = await meliGet(
          env,
          `/items/${encodeURIComponent(item_origem_id)}`,
          { include_attributes: "all" }
        );

        const categoryId = String(sourceRaw?.category_id ?? "").trim();
        if (!categoryId) throw new Error("O anuncio de origem nao informou category_id.");

        let categoryAttributes: any[] = [];
        try {
          const defs = await meliGet(
            env,
            `/categories/${encodeURIComponent(categoryId)}/attributes`
          );
          categoryAttributes = Array.isArray(defs) ? defs : [];
        } catch {
          categoryAttributes = [];
        }
        const defsById = new Map(
          categoryAttributes
            .filter((attribute: any) => attribute?.id)
            .map((attribute: any) => [String(attribute.id), attribute])
        );

        const sourceAttributes = Array.isArray(sourceRaw?.attributes)
          ? sourceRaw.attributes
          : [];
        const attributes = sourceAttributes
          .filter((attribute: any) => {
            if (!attribute?.id) return false;
            if (String(attribute.id) === "WEIGHT") return false;
            const def: any = defsById.get(String(attribute.id));
            if (!def) return false;
            if (def?.tags?.read_only === true) return false;
            return true;
          })
          .map((attribute: any) => {
            const valueId = attribute?.value_id ?? attribute?.values?.[0]?.id ?? null;
            const valueName =
              attribute?.value_name ?? attribute?.values?.[0]?.name ?? null;
            const result: Record<string, unknown> = { id: String(attribute.id) };
            if (valueId !== null && valueId !== undefined) {
              result.value_id = String(valueId);
            }
            if (
              valueName !== null &&
              valueName !== undefined &&
              String(valueName).trim() !== ""
            ) {
              result.value_name = String(valueName);
            }
            return result;
          })
          .filter((attribute: any) => attribute.value_id || attribute.value_name);

        const pictures = Array.isArray(sourceRaw?.pictures)
          ? sourceRaw.pictures
              .filter((picture: any) => picture?.id)
              .map((picture: any) => ({ id: String(picture.id) }))
          : [];

        const body: Record<string, unknown> = {
          family_name: familyName,
          category_id: categoryId,
          price: Number(preco),
          currency_id: String(sourceRaw?.currency_id ?? "BRL"),
          available_quantity: 0,
          buying_mode: String(sourceRaw?.buying_mode ?? "buy_it_now"),
          listing_type_id,
          condition: String(sourceRaw?.condition ?? "new"),
          attributes,
          pictures,
          channels:
            Array.isArray(sourceRaw?.channels) && sourceRaw.channels.length > 0
              ? sourceRaw.channels
              : ["marketplace"]
        };

        let validationError: string | null = null;
        try {
          await meliWrite(env, "POST", "/items/validate", body);
        } catch (error) {
          validationError = error instanceof Error ? error.message : String(error);
        }

        const validationBlocking =
          validationError !== null && validationError.includes('"type":"error"');

        const preview = {
          acao: confirmar ? "criar_teste_pausado" : "validacao_teste_independente",
          item_origem: compactItem(sourceRaw),
          family_name_proposto: familyName,
          body_publicacao: body,
          validacao_ok: !validationBlocking,
          validacao_com_avisos: validationError !== null && !validationBlocking,
          validacao_error: validationError,
          seguranca: {
            available_quantity: 0,
            esperado: "paused/out_of_stock",
            fecha_se_agrupar: true
          }
        };

        if (!confirmar || validationBlocking) return textResult(preview);

        requireListingWritesEnabled(env);
        const createdWrite = await meliWrite(env, "POST", "/items", body);
        const createdId = String(createdWrite?.data?.id ?? "");
        if (!/^MLB\d+$/.test(createdId)) {
          throw new Error("O Mercado Livre nao retornou um MLB valido no teste independente.");
        }

        const createdRaw = await meliGet(
          env,
          `/items/${encodeURIComponent(createdId)}`,
          { include_attributes: "all" }
        );

        const sourceUserProduct = String(sourceRaw?.user_product_id ?? "");
        const createdUserProduct = String(createdRaw?.user_product_id ?? "");
        const sourceFamily = String(sourceRaw?.family_id ?? "");
        const createdFamily = String(createdRaw?.family_id ?? "");

        const novoUserProduct =
          Boolean(createdUserProduct) && createdUserProduct !== sourceUserProduct;
        const novaFamilia = Boolean(createdFamily) && createdFamily !== sourceFamily;
        const independente = novoUserProduct && novaFamilia;

        let cleanup: any = null;
        if (!independente) {
          try {
            const closed = await meliWrite(
              env,
              "PUT",
              `/items/${encodeURIComponent(createdId)}`,
              { status: "closed" }
            );
            cleanup = {
              executado: true,
              status: closed?.data?.status ?? "closed"
            };
          } catch (error) {
            cleanup = {
              executado: false,
              erro: error instanceof Error ? error.message : String(error)
            };
          }
        }

        const sourceAfter = await meliGet(
          env,
          `/items/${encodeURIComponent(item_origem_id)}`,
          { include_attributes: "all" }
        );

        return textResult({
          ...preview,
          acao: independente
            ? "teste_independente_criado_pausado"
            : "teste_agrupou_e_foi_fechado",
          mlb_teste: createdId,
          item_teste: compactItem(createdRaw),
          comparacao: {
            origem_user_product_id: sourceUserProduct || null,
            teste_user_product_id: createdUserProduct || null,
            novo_user_product: novoUserProduct,
            origem_family_id: sourceRaw?.family_id ?? null,
            teste_family_id: createdRaw?.family_id ?? null,
            nova_familia: novaFamilia,
            independente
          },
          origem_pos_teste: {
            user_product_id: sourceAfter?.user_product_id ?? null,
            family_id: sourceAfter?.family_id ?? null,
            family_name: sourceAfter?.family_name ?? null,
            status: sourceAfter?.status ?? null
          },
          cleanup
        });
      }

      const resolved = await resolveListingReference(env, user_product_id);
      const items = resolved.items;
      if (items.length >= 30) {
        return textResult({
          acao: "bloqueado_limite_condicoes",
          user_product_id,
          total_condicoes: items.length,
          mensagem:
            "Este User Product ja atingiu o limite de 30 condicoes de venda informado pelo Mercado Livre."
        });
      }

      let sourceItem: any = null;
      if (item_origem_id) {
        sourceItem = items.find((item: any) => String(item?.id) === String(item_origem_id));
        if (!sourceItem) {
          throw new Error("O item_origem_id informado nao pertence ao User Product.");
        }
      } else if (items.length === 1) {
        sourceItem = items[0];
      } else {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          user_product_id,
          mensagem:
            "Este User Product possui mais de uma condicao de venda. Informe item_origem_id para definir categoria, canal e configuracao de envio que servirao de referencia.",
          items: items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null,
            price: item?.price ?? null,
            listing_type_id: item?.listing_type_id ?? null,
            logistic_type: item?.shipping?.logistic_type ?? null,
            inventory_id: item?.inventory_id ?? null
          }))
        });
      }

      const categoryId = String(sourceItem?.category_id ?? "").trim();
      const currencyId = String(sourceItem?.currency_id ?? "BRL").trim() || "BRL";
      if (!categoryId) {
        throw new Error("O anuncio de referencia nao informou category_id.");
      }

      const existingCondition = items.find(
        (item: any) =>
          String(item?.id ?? "") !== String(sourceItem?.id ?? "") &&
          String(item?.listing_type_id ?? "") === String(listing_type_id)
      );

      if (existingCondition) {
        const existingId = String(existingCondition?.id ?? "");
        const existingRaw = await meliGet(
          env,
          `/items/${encodeURIComponent(existingId)}`,
          { include_attributes: "all" }
        );

        const sourceSku = String(getSellerSku(sourceItem) ?? "").trim();
        const targetSku = String(getSellerSku(existingRaw) ?? "").trim();

        let sourceFiscal: any = null;
        let sourceFiscalError: string | null = null;
        try {
          sourceFiscal = await meliGet(
            env,
            `/items/${encodeURIComponent(String(sourceItem?.id))}/fiscal_information/detail`
          );
        } catch (error) {
          sourceFiscalError = error instanceof Error ? error.message : String(error);
        }

        let targetFiscal: any = null;
        let targetFiscalError: string | null = null;
        try {
          targetFiscal = await meliGet(
            env,
            `/items/${encodeURIComponent(existingId)}/fiscal_information/detail`
          );
        } catch (error) {
          targetFiscalError = error instanceof Error ? error.message : String(error);
        }

        let targetCanInvoice: any = null;
        let targetCanInvoiceError: string | null = null;
        try {
          targetCanInvoice = await meliGet(
            env,
            `/can_invoice/items/${encodeURIComponent(existingId)}`
          );
        } catch (error) {
          targetCanInvoiceError = error instanceof Error ? error.message : String(error);
        }

        let moderation: any = null;
        let moderationError: string | null = null;
        try {
          moderation = await meliGet(
            env,
            `/items/${encodeURIComponent(existingId)}/last_moderations`
          );
        } catch (error) {
          moderationError = error instanceof Error ? error.message : String(error);
        }

        const existingPreview = {
          acao: confirmar ? "recuperar_condicao_existente" : "condicao_existente",
          user_product_id,
          item_origem: compactItem(sourceItem),
          condicao_existente: compactItem(existingRaw),
          fiscal: {
            mesmo_sku: Boolean(sourceSku && targetSku && sourceSku === targetSku),
            sku: targetSku || sourceSku || null,
            origem: sourceFiscal,
            origem_error: sourceFiscalError,
            destino: targetFiscal,
            destino_error: targetFiscalError,
            can_invoice: targetCanInvoice,
            can_invoice_error: targetCanInvoiceError
          },
          moderacao: moderation,
          moderacao_error: moderationError
        };

        if (!confirmar) return textResult(existingPreview);
        if (!motivo || motivo.trim().length < 5) {
          throw new Error(
            "Para recuperar/ativar a condicao existente, informe um motivo com pelo menos 5 caracteres."
          );
        }
        requireListingWritesEnabled(env);

        let fiscalLink: any = null;
        let fiscalLinkError: string | null = null;
        if (sourceSku && targetSku && sourceSku === targetSku && sourceFiscal) {
          try {
            fiscalLink = await meliWrite(
              env,
              "POST",
              "/items/fiscal_information/items",
              { sku: targetSku, item_id: existingId, variation_id: "" }
            );
          } catch (error) {
            fiscalLinkError = error instanceof Error ? error.message : String(error);
          }
        }

        let canInvoiceAfter: any = null;
        let canInvoiceAfterError: string | null = null;
        try {
          canInvoiceAfter = await meliGet(
            env,
            `/can_invoice/items/${encodeURIComponent(existingId)}`
          );
        } catch (error) {
          canInvoiceAfterError = error instanceof Error ? error.message : String(error);
        }

        let activation: any = null;
        let activationError: string | null = null;
        if (canInvoiceAfter?.status === true) {
          try {
            activation = await meliWrite(
              env,
              "PUT",
              `/items/${encodeURIComponent(existingId)}`,
              { status: "active" }
            );
          } catch (error) {
            activationError = error instanceof Error ? error.message : String(error);
          }
        }

        const finalRaw = await meliGet(
          env,
          `/items/${encodeURIComponent(existingId)}`,
          { include_attributes: "all" }
        );

        return textResult({
          ...existingPreview,
          acao:
            canInvoiceAfter?.status !== true
              ? "fiscal_nao_apto"
              : activationError
                ? "ativacao_falhou"
                : "ativacao_tentada",
          fiscal_link: fiscalLink?.data ?? null,
          fiscal_link_error: fiscalLinkError,
          can_invoice_final: canInvoiceAfter,
          can_invoice_final_error: canInvoiceAfterError,
          ativacao: activation?.data ?? null,
          ativacao_error: activationError,
          anuncio_final: compactItem(finalRaw),
          full_confirmado:
            String(finalRaw?.shipping?.logistic_type ?? "") === "fulfillment" &&
            Boolean(finalRaw?.inventory_id)
        });
      }

      let stock: any = null;
      let stockError: string | null = null;
      try {
        stock = await meliGet(
          env,
          `/user-products/${encodeURIComponent(user_product_id)}/stock`
        );
      } catch (error) {
        stockError = error instanceof Error ? error.message : String(error);
      }
      const stockLocations = Array.isArray(stock?.locations) ? stock.locations : [];
      const fullStock = stockLocations
        .filter((location: any) => String(location?.type) === "meli_facility")
        .reduce((sum: number, location: any) => {
          const quantity = Number(location?.quantity);
          return sum + (Number.isFinite(quantity) ? quantity : 0);
        }, 0);

      let shippability: any = null;
      let shippabilityError: string | null = null;
      try {
        shippability = await meliGet(
          env,
          `/customers/marketplace/sites/MLB/user-products/${encodeURIComponent(
            user_product_id
          )}/contracts/shippability/services`,
          { legacy_attributes: "true" }
        );
      } catch (error) {
        shippabilityError = error instanceof Error ? error.message : String(error);
      }
      const services = Array.isArray(shippability?.services) ? shippability.services : [];
      const fullServiceAvailable = services.some((service: any) => {
        if (String(service?.legacy_attributes?.logistic_type ?? "") === "fulfillment") {
          return true;
        }
        const attrs = Array.isArray(service?.distribution_attributes)
          ? service.distribution_attributes
          : [];
        return attrs.some((entry: any) => String(entry?.stock_origin ?? "") === "meli");
      });

      const sourceShipping = sourceItem?.shipping ?? {};
      const sourceIsFull =
        String(sourceShipping?.logistic_type ?? "") === "fulfillment" ||
        Boolean(sourceItem?.inventory_id);

      const chosenFreeShipping =
        typeof free_shipping === "boolean" ? free_shipping : sourceShipping?.free_shipping;

      // The User Product item endpoint accepts shipping as optional. For existing
      // User Products, Mercado Livre derives the eligible logistics service from
      // the UP/stock contract. Sending legacy shipping fields can trigger a
      // validation_error, so creation uses the documented minimal payload and the
      // tool verifies Full immediately after creation.
      const body: Record<string, unknown> = {
        price: Number(preco),
        category_id: categoryId,
        currency_id: currencyId,
        buying_mode: "buy_it_now",
        listing_type_id
      };
      if (sourceItem?.catalog_listing === true) {
        if (!sourceItem?.catalog_product_id) {
          throw new Error(
            "O anuncio de referencia e de catalogo, mas nao informou catalog_product_id."
          );
        }
        body.catalog_listing = true;
        body.catalog_product_id = sourceItem.catalog_product_id;
      }

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        user_product_id,
        item_origem: {
          mlb: sourceItem?.id ?? null,
          title: sourceItem?.title ?? null,
          category_id: sourceItem?.category_id ?? null,
          price: sourceItem?.price ?? null,
          listing_type_id: sourceItem?.listing_type_id ?? null,
          logistic_type: sourceShipping?.logistic_type ?? null,
          inventory_id: sourceItem?.inventory_id ?? null
        },
        nova_condicao: {
          preco: Number(preco),
          listing_type_id,
          free_shipping:
            typeof chosenFreeShipping === "boolean" ? chosenFreeShipping : null,
          exigir_full
        },
        estoque_user_product: {
          total_reportado: stock?.total ?? stock?.available_quantity ?? null,
          full_meli_facility: fullStock,
          locations: stockLocations
        },
        elegibilidade_envio: {
          full_disponivel: fullServiceAvailable,
          erro_consulta: shippabilityError
        },
        body_publicacao: body,
        observacoes: [
          "O Mercado Livre herda titulo, atributos, fotos e estoque do User Product; esses campos nao sao enviados.",
          "A criacao usa o payload minimo documentado; a configuracao de envio e derivada pelo Mercado Livre a partir do User Product e do contrato de estoque.",
          exigir_full
            ? "A ferramenta exige Full: valida estoque/servico antes e confirma a logistica depois da criacao, pausando por seguranca se Full nao for confirmado."
            : "A ferramenta nao exigira Full nesta criacao."
        ],
        erros_consulta: {
          estoque: stockError,
          shippability: shippabilityError
        },
        escrita_anuncios_habilitada: listingWritesEnabled(env)
      };

      if (exigir_full && !sourceIsFull) {
        return textResult({
          ...preview,
          acao: "bloqueado_origem_nao_full",
          mensagem:
            "O item de referencia nao esta identificado como Full. Escolha um MLB de origem com logistic_type=fulfillment/inventory_id."
        });
      }
      if (exigir_full && stock && fullStock <= 0) {
        return textResult({
          ...preview,
          acao: "bloqueado_sem_estoque_full",
          mensagem:
            "O User Product nao possui estoque em meli_facility (Full) no momento. Nenhum anuncio sera criado."
        });
      }
      if (exigir_full && shippability && !fullServiceAvailable) {
        return textResult({
          ...preview,
          acao: "bloqueado_sem_servico_full",
          mensagem:
            "O Mercado Livre nao informou o servico Full como disponivel para este User Product. Nenhum anuncio sera criado."
        });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error(
          "Para criar a nova condicao de venda, informe um motivo com pelo menos 5 caracteres."
        );
      }

      requireListingWritesEnabled(env);
      const write = await meliWrite(
        env,
        "POST",
        `/user-products/${encodeURIComponent(user_product_id)}/items`,
        body
      );
      const createdId = String(write?.data?.id ?? "");
      if (!/^MLB\d+$/.test(createdId)) {
        throw new Error(
          "O Mercado Livre respondeu a criacao, mas nao retornou um item_id MLB valido."
        );
      }

      const createdRaw = await meliGet(
        env,
        `/items/${encodeURIComponent(createdId)}`,
        { include_attributes: "all" }
      );
      const created = compactItem(createdRaw);
      const sameUserProduct =
        String(createdRaw?.user_product_id ?? "") === String(user_product_id);
      const createdIsFull =
        String(createdRaw?.shipping?.logistic_type ?? "") === "fulfillment" ||
        Boolean(createdRaw?.inventory_id);

      let rollback: any = null;
      if (!sameUserProduct || (exigir_full && !createdIsFull)) {
        try {
          const paused = await meliWrite(
            env,
            "PUT",
            `/items/${encodeURIComponent(createdId)}`,
            { status: "paused" }
          );
          rollback = {
            executado: true,
            status: "paused",
            endpoint: paused.path_used
          };
        } catch (error) {
          rollback = {
            executado: false,
            erro: error instanceof Error ? error.message : String(error)
          };
        }

        const audit_id = await recordOperationAudit(
          env,
          "listing:create:user_product:audit",
          {
            tipo: "create_user_product_item_verification_failed",
            user_product_id,
            motivo: motivo.trim(),
            item_origem_id: sourceItem?.id ?? null,
            solicitado: body,
            criado: created,
            verificacoes: {
              same_user_product: sameUserProduct,
              full_confirmado: createdIsFull
            },
            rollback,
            endpoint: write.path_used
          }
        );

        return textResult({
          ...preview,
          acao: "criado_mas_pausado_por_seguranca",
          audit_id,
          mlb_criado: createdId,
          endpoint_utilizado: write.path_used,
          verificacoes: {
            mesmo_user_product: sameUserProduct,
            full_confirmado: createdIsFull
          },
          rollback,
          anuncio_criado: created,
          mensagem:
            "A nova condicao foi criada, mas a verificacao de seguranca nao confirmou todos os requisitos. A ferramenta tentou pausa-la imediatamente."
        });
      }

      const audit_id = await recordOperationAudit(
        env,
        "listing:create:user_product:audit",
        {
          tipo: "create_user_product_item",
          user_product_id,
          motivo: motivo.trim(),
          item_origem_id: sourceItem?.id ?? null,
          solicitado: body,
          criado: created,
          verificacoes: {
            same_user_product: sameUserProduct,
            full_confirmado: createdIsFull
          },
          endpoint: write.path_used
        }
      );

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        mlb_criado: createdId,
        endpoint_utilizado: write.path_used,
        verificacoes: {
          mesmo_user_product: sameUserProduct,
          full_confirmado: createdIsFull
        },
        anuncio_criado: created
      });
    }
  );

  server.registerTool(
    "diagnosticar_publicacao_nova",
    {
      description:
        "Diagnostica uma nova condicao de venda da Stop Kar: status, Full, moderacao e situacao dos dados fiscais/capacidade de faturamento. Somente leitura.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/)
      }
    },
    async ({ item_id }) => {
      const raw = await meliGet(
        env,
        `/items/${encodeURIComponent(item_id)}`,
        { include_attributes: "all" }
      );

      let fiscal: any = null;
      let fiscal_error: string | null = null;
      try {
        fiscal = await meliGet(
          env,
          `/items/${encodeURIComponent(item_id)}/fiscal_information/detail`
        );
      } catch (error) {
        fiscal_error = error instanceof Error ? error.message : String(error);
      }

      let can_invoice: any = null;
      let can_invoice_error: string | null = null;
      try {
        can_invoice = await meliGet(
          env,
          `/can_invoice/items/${encodeURIComponent(item_id)}`
        );
      } catch (error) {
        can_invoice_error = error instanceof Error ? error.message : String(error);
      }

      let moderacao: any = null;
      let moderacao_error: string | null = null;
      try {
        moderacao = await meliGet(
          env,
          `/items/${encodeURIComponent(item_id)}/last_moderations`
        );
      } catch (error) {
        moderacao_error = error instanceof Error ? error.message : String(error);
      }

      return textResult({
        item: compactItem(raw),
        fiscal,
        fiscal_error,
        can_invoice,
        can_invoice_error,
        moderacao,
        moderacao_error
      });
    }
  );

  server.registerTool(
    "vincular_fiscal_e_ativar_anuncio",
    {
      description:
        "Vincula ao anuncio novo o cadastro fiscal ja existente do mesmo SKU de um anuncio de origem, valida faturamento e tenta ativar. Nao cria dados fiscais novos e bloqueia se SKU/User Product nao coincidirem.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/),
        item_origem_id: z.string().regex(/^MLB\d+$/),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, item_origem_id, confirmar, motivo }) => {
      const [targetRaw, sourceRaw] = await Promise.all([
        meliGet(env, `/items/${encodeURIComponent(item_id)}`, { include_attributes: "all" }),
        meliGet(env, `/items/${encodeURIComponent(item_origem_id)}`, { include_attributes: "all" })
      ]);

      const targetSku = String(getSellerSku(targetRaw) ?? "").trim();
      const sourceSku = String(getSellerSku(sourceRaw) ?? "").trim();
      const targetUserProduct = String(targetRaw?.user_product_id ?? "").trim();
      const sourceUserProduct = String(sourceRaw?.user_product_id ?? "").trim();

      const previewBase = {
        acao: confirmar ? "gravar" : "simulacao",
        item_novo: compactItem(targetRaw),
        item_origem: compactItem(sourceRaw),
        validacoes: {
          mesmo_sku: Boolean(targetSku && sourceSku && targetSku === sourceSku),
          mesmo_user_product: Boolean(
            targetUserProduct && sourceUserProduct && targetUserProduct === sourceUserProduct
          ),
          sku: targetSku || null
        }
      };

      if (!targetSku || !sourceSku || targetSku !== sourceSku) {
        return textResult({
          ...previewBase,
          acao: "bloqueado_sku",
          mensagem: "O SKU do anuncio novo nao coincide com o anuncio de origem; nenhum dado fiscal sera vinculado."
        });
      }
      if (
        !targetUserProduct ||
        !sourceUserProduct ||
        targetUserProduct !== sourceUserProduct
      ) {
        return textResult({
          ...previewBase,
          acao: "bloqueado_user_product",
          mensagem: "Os anuncios nao pertencem ao mesmo User Product; nenhuma alteracao sera feita."
        });
      }

      let sourceFiscal: any = null;
      let sourceFiscalError: string | null = null;
      try {
        sourceFiscal = await meliGet(
          env,
          `/items/${encodeURIComponent(item_origem_id)}/fiscal_information/detail`
        );
      } catch (error) {
        sourceFiscalError = error instanceof Error ? error.message : String(error);
      }

      let sourceCanInvoice: any = null;
      let sourceCanInvoiceError: string | null = null;
      try {
        sourceCanInvoice = await meliGet(
          env,
          `/can_invoice/items/${encodeURIComponent(item_origem_id)}`
        );
      } catch (error) {
        sourceCanInvoiceError = error instanceof Error ? error.message : String(error);
      }

      const preview = {
        ...previewBase,
        fiscal_origem: sourceFiscal,
        fiscal_origem_error: sourceFiscalError,
        can_invoice_origem: sourceCanInvoice,
        can_invoice_origem_error: sourceCanInvoiceError,
        operacao_planejada: {
          vincular_sku_fiscal: targetSku,
          item_id,
          variation_id: ""
        }
      };

      if (!sourceFiscal || sourceCanInvoice?.status === false) {
        return textResult({
          ...preview,
          acao: "bloqueado_origem_fiscal_invalida",
          mensagem:
            "O anuncio de origem nao possui dados fiscais validos/aptos para faturamento; nao e seguro replicar o vinculo."
        });
      }

      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Informe um motivo com pelo menos 5 caracteres.");
      }

      requireListingWritesEnabled(env);

      let fiscalLink: any = null;
      let fiscalLinkError: string | null = null;
      try {
        fiscalLink = await meliWrite(
          env,
          "POST",
          "/items/fiscal_information/items",
          {
            sku: targetSku,
            item_id,
            variation_id: ""
          }
        );
      } catch (error) {
        fiscalLinkError = error instanceof Error ? error.message : String(error);
      }

      let targetFiscal: any = null;
      let targetFiscalError: string | null = null;
      try {
        targetFiscal = await meliGet(
          env,
          `/items/${encodeURIComponent(item_id)}/fiscal_information/detail`
        );
      } catch (error) {
        targetFiscalError = error instanceof Error ? error.message : String(error);
      }

      let targetCanInvoice: any = null;
      let targetCanInvoiceError: string | null = null;
      try {
        targetCanInvoice = await meliGet(
          env,
          `/can_invoice/items/${encodeURIComponent(item_id)}`
        );
      } catch (error) {
        targetCanInvoiceError = error instanceof Error ? error.message : String(error);
      }

      if (targetCanInvoice?.status !== true) {
        return textResult({
          ...preview,
          acao: "fiscal_vinculado_mas_nao_apto",
          fiscal_link: fiscalLink?.data ?? null,
          fiscal_link_error: fiscalLinkError,
          fiscal_novo: targetFiscal,
          fiscal_novo_error: targetFiscalError,
          can_invoice_novo: targetCanInvoice,
          can_invoice_novo_error: targetCanInvoiceError,
          mensagem:
            "O vinculo fiscal foi tentado, mas o Mercado Livre ainda nao confirmou que o anuncio esta apto a faturar; o anuncio nao foi ativado."
        });
      }

      let activation: any = null;
      let activationError: string | null = null;
      try {
        activation = await meliWrite(
          env,
          "PUT",
          `/items/${encodeURIComponent(item_id)}`,
          { status: "active" }
        );
      } catch (error) {
        activationError = error instanceof Error ? error.message : String(error);
      }

      const finalRaw = await meliGet(
        env,
        `/items/${encodeURIComponent(item_id)}`,
        { include_attributes: "all" }
      );
      const finalItem = compactItem(finalRaw);
      const fullConfirmado =
        String(finalRaw?.shipping?.logistic_type ?? "") === "fulfillment" &&
        Boolean(finalRaw?.inventory_id);

      return textResult({
        ...preview,
        acao: activationError ? "fiscal_ok_ativacao_falhou" : "fiscal_ok_ativacao_tentada",
        fiscal_link: fiscalLink?.data ?? null,
        fiscal_link_error: fiscalLinkError,
        fiscal_novo: targetFiscal,
        fiscal_novo_error: targetFiscalError,
        can_invoice_novo: targetCanInvoice,
        can_invoice_novo_error: targetCanInvoiceError,
        ativacao: activation?.data ?? null,
        ativacao_error: activationError,
        full_confirmado: fullConfirmado,
        anuncio_final: finalItem
      });
    }
  );

  server.registerTool(
    "testar_anuncio_independente",
    {
      description:
        "Valida ou cria, com estoque zero e portanto pausado, um novo item a partir de um anuncio existente sem enviar user_product_id/family_id. Serve para testar se o Mercado Livre gera novo User Product/familia independente. Se a criacao cair no mesmo User Product ou familia da origem, fecha automaticamente o item de teste.",
      inputSchema: {
        item_origem_id: z.string().regex(/^MLB\d+$/),
        family_name: z.string().min(3).max(60),
        preco: z.number().positive(),
        listing_type_id: z.enum(["gold_special", "gold_pro"]).optional().default("gold_special"),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_origem_id, family_name, preco, listing_type_id, confirmar, motivo }) => {
      const sourceRaw = await meliGet(
        env,
        `/items/${encodeURIComponent(item_origem_id)}`,
        { include_attributes: "all" }
      );

      const categoryId = String(sourceRaw?.category_id ?? "").trim();
      if (!categoryId) throw new Error("O anuncio de origem nao informou category_id.");

      let categoryAttributes: any[] = [];
      try {
        const defs = await meliGet(
          env,
          `/categories/${encodeURIComponent(categoryId)}/attributes`
        );
        categoryAttributes = Array.isArray(defs) ? defs : [];
      } catch {
        categoryAttributes = [];
      }
      const defsById = new Map(
        categoryAttributes
          .filter((attribute: any) => attribute?.id)
          .map((attribute: any) => [String(attribute.id), attribute])
      );

      const sourceAttributes = Array.isArray(sourceRaw?.attributes)
        ? sourceRaw.attributes
        : [];
      const attributes = sourceAttributes
        .filter((attribute: any) => {
          if (!attribute?.id) return false;
          const def: any = defsById.get(String(attribute.id));
          if (!def) return false;
          if (def?.tags?.read_only === true) return false;
          return true;
        })
        .map((attribute: any) => {
          const valueId = attribute?.value_id ?? attribute?.values?.[0]?.id ?? null;
          const valueName =
            attribute?.value_name ?? attribute?.values?.[0]?.name ?? null;
          const result: Record<string, unknown> = { id: String(attribute.id) };
          if (valueId !== null && valueId !== undefined) result.value_id = String(valueId);
          if (
            (valueId === null || valueId === undefined) &&
            valueName !== null &&
            valueName !== undefined &&
            String(valueName).trim() !== ""
          ) {
            result.value_name = String(valueName);
          }
          return result;
        })
        .filter((attribute: any) => attribute.value_id || attribute.value_name);

      const pictures = Array.isArray(sourceRaw?.pictures)
        ? sourceRaw.pictures
            .filter((picture: any) => picture?.id)
            .map((picture: any) => ({ id: String(picture.id) }))
        : [];

      const body: Record<string, unknown> = {
        family_name: family_name.trim(),
        category_id: categoryId,
        price: Number(preco),
        currency_id: String(sourceRaw?.currency_id ?? "BRL"),
        available_quantity: 0,
        buying_mode: String(sourceRaw?.buying_mode ?? "buy_it_now"),
        listing_type_id,
        condition: String(sourceRaw?.condition ?? "new"),
        attributes,
        pictures,
        channels:
          Array.isArray(sourceRaw?.channels) && sourceRaw.channels.length > 0
            ? sourceRaw.channels
            : ["marketplace"],
        shipping: {
          mode: String(sourceRaw?.shipping?.mode ?? "me2"),
          free_shipping:
            typeof sourceRaw?.shipping?.free_shipping === "boolean"
              ? sourceRaw.shipping.free_shipping
              : true,
          logistic_type: "fulfillment"
        }
      };

      if (sourceRaw?.official_store_id) {
        body.official_store_id = sourceRaw.official_store_id;
      }

      let validation: any = null;
      let validationError: string | null = null;
      try {
        validation = await meliWrite(env, "POST", "/items/validate", body);
      } catch (error) {
        validationError = error instanceof Error ? error.message : String(error);
      }

      const preview = {
        acao: confirmar ? "criar_teste_pausado" : "validacao",
        item_origem: compactItem(sourceRaw),
        family_name_proposto: family_name.trim(),
        body_publicacao: body,
        validacao_ok: validationError === null,
        validacao_error: validationError,
        garantia_seguranca: {
          available_quantity: 0,
          esperado_status_inicial: "paused/out_of_stock",
          fecha_automaticamente_se_agrupar: true
        }
      };

      if (!confirmar || validationError) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Informe um motivo com pelo menos 5 caracteres.");
      }

      requireListingWritesEnabled(env);
      const createdWrite = await meliWrite(env, "POST", "/items", body);
      const createdId = String(createdWrite?.data?.id ?? "");
      if (!/^MLB\d+$/.test(createdId)) {
        throw new Error("O Mercado Livre nao retornou um MLB valido no teste.");
      }

      const createdRaw = await meliGet(
        env,
        `/items/${encodeURIComponent(createdId)}`,
        { include_attributes: "all" }
      );

      const sourceUserProduct = String(sourceRaw?.user_product_id ?? "");
      const createdUserProduct = String(createdRaw?.user_product_id ?? "");
      const sourceFamily = String(sourceRaw?.family_id ?? "");
      const createdFamily = String(createdRaw?.family_id ?? "");

      const novoUserProduct =
        Boolean(createdUserProduct) && createdUserProduct !== sourceUserProduct;
      const novaFamilia = Boolean(createdFamily) && createdFamily !== sourceFamily;
      const independente = novoUserProduct && novaFamilia;

      let cleanup: any = null;
      if (!independente) {
        try {
          const closed = await meliWrite(
            env,
            "PUT",
            `/items/${encodeURIComponent(createdId)}`,
            { status: "closed" }
          );
          cleanup = {
            executado: true,
            status: closed?.data?.status ?? "closed",
            endpoint: closed.path_used
          };
        } catch (error) {
          cleanup = {
            executado: false,
            erro: error instanceof Error ? error.message : String(error)
          };
        }
      }

      const sourceAfter = await meliGet(
        env,
        `/items/${encodeURIComponent(item_origem_id)}`,
        { include_attributes: "all" }
      );

      return textResult({
        ...preview,
        acao: independente ? "teste_independente_criado_pausado" : "teste_agrupou_e_foi_fechado",
        mlb_teste: createdId,
        item_teste: compactItem(createdRaw),
        comparacao: {
          origem_user_product_id: sourceUserProduct || null,
          teste_user_product_id: createdUserProduct || null,
          novo_user_product: novoUserProduct,
          origem_family_id: sourceRaw?.family_id ?? null,
          teste_family_id: createdRaw?.family_id ?? null,
          nova_familia: novaFamilia,
          independente
        },
        origem_pos_teste: {
          user_product_id: sourceAfter?.user_product_id ?? null,
          family_id: sourceAfter?.family_id ?? null,
          family_name: sourceAfter?.family_name ?? null,
          status: sourceAfter?.status ?? null
        },
        cleanup
      });
    }
  );

  server.registerTool(
    "consultar_ficha_tecnica_anuncio",
    {
      description:
        "Consulta a ficha tecnica completa de um anuncio da Stop Kar, cruza os atributos atuais com os requisitos oficiais da categoria e identifica campos obrigatorios ausentes que podem reduzir exposicao. Somente leitura.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB ou MLBU."),
        mlb_id: z
          .string()
          .regex(/^MLB\d+$/)
          .optional()
          .describe("MLB especifico quando um MLBU estiver ligado a mais de um anuncio."),
        incluir_opcionais: z.boolean().optional().default(false)
      }
    },
    async ({ item_id, mlb_id, incluir_opcionais }) => {
      const choice = await chooseListingForWrite(env, item_id, mlb_id);
      if (!choice.selected) {
        return textResult({
          acao: "selecao_necessaria",
          referencia: choice.resolved.reference,
          user_product_id: choice.resolved.user_product_id,
          mensagem:
            "Este MLBU esta ligado a mais de um MLB. Informe mlb_id para consultar a ficha tecnica de um anuncio especifico.",
          itens: choice.resolved.items.map((item: any) => ({
            id: item?.id ?? null,
            title: item?.title ?? null,
            status: item?.status ?? null,
            seller_sku: getSellerSku(item)
          }))
        });
      }

      const item = await meliGet(
        env,
        `/items/${encodeURIComponent(String(choice.selected.id))}`,
        {
          include_attributes: "all",
          include_internal_attributes: "true"
        }
      );
      const categoryId = String(item?.category_id || "");
      if (!categoryId) throw new Error("O anuncio nao retornou category_id.");

      let categoryAttributes: any[] = [];
      let technicalInput: any = null;
      let categoryAttributesError: string | null = null;
      let technicalInputError: string | null = null;

      try {
        const data = await meliGet(env, `/categories/${encodeURIComponent(categoryId)}/attributes`);
        categoryAttributes = Array.isArray(data) ? data : [];
      } catch (error) {
        categoryAttributesError = error instanceof Error ? error.message : String(error);
      }

      try {
        technicalInput = await meliGet(
          env,
          `/categories/${encodeURIComponent(categoryId)}/technical_specs/input`
        );
      } catch (error) {
        technicalInputError = error instanceof Error ? error.message : String(error);
      }

      if (categoryAttributes.length === 0 && !technicalInput) {
        throw new Error(
          `Nao foi possivel consultar os atributos da categoria ${categoryId}. ` +
            `attributes: ${categoryAttributesError || "sem retorno"}; technical_specs: ${technicalInputError || "sem retorno"}`
        );
      }

      const definitions = mergeTechnicalDefinitions(categoryAttributes, technicalInput);
      const currentAttributes = Array.isArray(item?.attributes) ? item.attributes : [];
      const currentById = new Map(
        currentAttributes
          .filter((attribute: any) => attribute?.id)
          .map((attribute: any) => [String(attribute.id), attribute] as const)
      );

      const specs = [...definitions.values()]
        .map((definition: any) =>
          compactTechnicalDefinition(
            definition,
            currentById.get(String(definition.id)),
            item?.condition
          )
        )
        .sort((a: any, b: any) => {
          if (a.required !== b.required) return a.required ? -1 : 1;
          if (a.preenchido !== b.preenchido) return a.preenchido ? 1 : -1;
          return Number(b.relevance || 0) - Number(a.relevance || 0);
        });

      const obrigatorios = specs.filter((spec: any) => spec.required);
      const faltantes = obrigatorios.filter((spec: any) => !spec.preenchido);
      const retornoSpecs = incluir_opcionais
        ? specs
        : specs.filter((spec: any) => spec.required || !spec.preenchido);

      return textResult({
        somente_leitura: true,
        item: {
          id: item?.id ?? null,
          user_product_id: item?.user_product_id ?? null,
          title: item?.title ?? null,
          seller_sku: getSellerSku(item),
          status: item?.status ?? null,
          condition: item?.condition ?? null,
          category_id: categoryId,
          tags: Array.isArray(item?.tags) ? item.tags : [],
          incomplete_technical_specs:
            Array.isArray(item?.tags) && item.tags.includes("incomplete_technical_specs")
        },
        resumo: {
          atributos_atuais: currentAttributes.length,
          atributos_catalogados_na_categoria: definitions.size,
          obrigatorios_total: obrigatorios.length,
          obrigatorios_faltantes: faltantes.length,
          faltantes_ids: faltantes.map((spec: any) => spec.id)
        },
        ficha_tecnica: retornoSpecs,
        erros_fontes: {
          category_attributes: categoryAttributesError,
          technical_specs_input: technicalInputError
        }
      });
    }
  );

  server.registerTool(
    "editar_ficha_tecnica_anuncio",
    {
      description:
        "Pre-visualiza ou altera com seguranca atributos da ficha tecnica de um anuncio da Stop Kar. Valida os IDs contra a categoria, bloqueia remocao por padrao e so grava com confirmar=true e motivo.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB ou MLBU."),
        mlb_id: z
          .string()
          .regex(/^MLB\d+$/)
          .optional()
          .describe("MLB especifico quando um MLBU estiver ligado a mais de um anuncio."),
        atributos: z
          .array(
            z.object({
              id: z.string().min(1).max(100),
              value_id: z.string().nullable().optional(),
              value_name: z.string().max(1000).nullable().optional()
            })
          )
          .min(1)
          .max(30),
        permitir_remocao: z.boolean().optional().default(false),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, mlb_id, atributos, permitir_remocao, confirmar, motivo }) => {
      const choice = await chooseListingForWrite(env, item_id, mlb_id);
      if (!choice.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          referencia: choice.resolved.reference,
          user_product_id: choice.resolved.user_product_id,
          mensagem:
            "Este MLBU esta ligado a mais de um MLB. Nenhuma alteracao foi feita. Informe mlb_id.",
          itens: choice.resolved.items.map((item: any) => ({
            id: item?.id ?? null,
            title: item?.title ?? null,
            seller_sku: getSellerSku(item)
          }))
        });
      }

      const item = await meliGet(
        env,
        `/items/${encodeURIComponent(String(choice.selected.id))}`,
        {
          include_attributes: "all",
          include_internal_attributes: "true"
        }
      );
      const categoryId = String(item?.category_id || "");
      if (!categoryId) throw new Error("O anuncio nao retornou category_id.");

      const [categoryAttributes, technicalInput] = await Promise.all([
        meliGet(env, `/categories/${encodeURIComponent(categoryId)}/attributes`).catch(() => []),
        meliGet(env, `/categories/${encodeURIComponent(categoryId)}/technical_specs/input`).catch(
          () => null
        )
      ]);
      const definitions = mergeTechnicalDefinitions(
        Array.isArray(categoryAttributes) ? categoryAttributes : [],
        technicalInput
      );
      if (definitions.size === 0) {
        throw new Error(
          `Nao foi possivel validar os atributos da categoria ${categoryId}; nenhuma alteracao foi feita.`
        );
      }

      const currentAttributes = Array.isArray(item?.attributes) ? item.attributes : [];
      const currentById = new Map(
        currentAttributes
          .filter((attribute: any) => attribute?.id)
          .map((attribute: any) => [String(attribute.id), attribute] as const)
      );

      const seen = new Set<string>();
      const normalized = atributos.map((entry: any) => {
        const id = String(entry.id || "").trim().toUpperCase();
        if (!id) throw new Error("Existe atributo sem id.");
        if (seen.has(id)) throw new Error(`Atributo duplicado no pedido: ${id}.`);
        seen.add(id);

        const definition = definitions.get(id);
        if (!definition) {
          throw new Error(
            `O atributo ${id} nao pertence a ficha tecnica conhecida da categoria ${categoryId}. Nenhuma alteracao foi feita.`
          );
        }

        const hasValueId = entry.value_id !== undefined && entry.value_id !== null;
        const hasValueName =
          entry.value_name !== undefined &&
          entry.value_name !== null &&
          String(entry.value_name).trim() !== "";
        const isRemoval =
          (entry.value_id === null || entry.value_id === undefined) &&
          (entry.value_name === null || entry.value_name === undefined || String(entry.value_name).trim() === "");

        if (isRemoval && !permitir_remocao) {
          throw new Error(
            `Remocao do atributo ${id} bloqueada. Use permitir_remocao=true somente se a exclusao for intencional.`
          );
        }

        const values = Array.isArray(definition.values) ? definition.values : [];
        let valueId = hasValueId ? String(entry.value_id) : undefined;
        let valueName = hasValueName ? String(entry.value_name).trim() : entry.value_name;

        if (!valueId && valueName && values.length > 0) {
          const exact = values.find(
            (value: any) =>
              String(value?.name || "").trim().toLocaleLowerCase("pt-BR") ===
              String(valueName).trim().toLocaleLowerCase("pt-BR")
          );
          if (exact?.id) valueId = String(exact.id);
        }

        if (
          definition.value_type === "list" &&
          values.length > 0 &&
          valueId &&
          valueId !== "-1" &&
          !values.some((value: any) => String(value?.id) === valueId)
        ) {
          throw new Error(
            `value_id ${valueId} nao esta entre os valores permitidos para ${id}.`
          );
        }

        if (
          definition.value_type === "list" &&
          values.length > 0 &&
          !valueId &&
          valueName &&
          definition?.ui_config?.allow_custom_value !== true
        ) {
          throw new Error(
            `O atributo ${id} aceita uma lista controlada. Informe um value_id/valor sugerido valido.`
          );
        }

        if (
          definition.value_max_length &&
          valueName &&
          String(valueName).length > Number(definition.value_max_length)
        ) {
          throw new Error(
            `O valor de ${id} excede o limite de ${definition.value_max_length} caracteres.`
          );
        }

        const payload: any = { id };
        if (entry.value_id === null) payload.value_id = null;
        else if (valueId !== undefined) payload.value_id = valueId;
        if (entry.value_name === null) payload.value_name = null;
        else if (valueName !== undefined) payload.value_name = valueName;
        return payload;
      });

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item: {
          id: item?.id ?? null,
          user_product_id: item?.user_product_id ?? null,
          title: item?.title ?? null,
          seller_sku: getSellerSku(item),
          category_id: categoryId,
          tags: Array.isArray(item?.tags) ? item.tags : []
        },
        alteracoes: normalized.map((requested: any) => ({
          id: requested.id,
          nome: definitions.get(requested.id)?.name ?? null,
          antes: currentById.get(requested.id)
            ? compactTechnicalAttribute(currentById.get(requested.id))
            : null,
          solicitado: requested
        }))
      };

      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error(
          "Para alterar a ficha tecnica, informe um motivo com pelo menos 5 caracteres."
        );
      }

      requireListingWritesEnabled(env);
      const write = await meliWrite(
        env,
        "PUT",
        `/items/${encodeURIComponent(String(item.id))}`,
        { attributes: normalized }
      );

      const after = await meliGet(
        env,
        `/items/${encodeURIComponent(String(item.id))}`,
        {
          include_attributes: "all",
          include_internal_attributes: "true"
        }
      );
      const afterAttributes = Array.isArray(after?.attributes) ? after.attributes : [];
      const afterById = new Map<string, any>(
        afterAttributes
          .filter((attribute: any) => attribute?.id)
          .map((attribute: any) => [String(attribute.id), attribute] as const)
      );

      const resultados = normalized.map((requested: any) => {
        const saved = afterById.get(requested.id);
        const idMatches =
          requested.value_id === undefined ||
          String(saved?.value_id ?? "") === String(requested.value_id ?? "");
        const nameMatches =
          requested.value_name === undefined ||
          String(saved?.value_name ?? "") === String(requested.value_name ?? "");
        return {
          id: requested.id,
          solicitado: requested,
          depois: saved ? compactTechnicalAttribute(saved) : null,
          confirmado_na_api: idMatches && nameMatches
        };
      });

      const audit_id = await recordOperationAudit(env, "listing:technical_specs:audit", {
        tipo: "technical_specs_update",
        item_id: item.id,
        user_product_id: item?.user_product_id ?? null,
        category_id: categoryId,
        motivo: motivo.trim(),
        antes: preview.alteracoes,
        solicitado: normalized,
        depois: resultados,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: resultados.every((result: any) => result.confirmado_na_api)
          ? "gravado"
          : "gravado_com_verificacao_pendente",
        audit_id,
        endpoint_utilizado: write.path_used,
        resultados,
        tags_depois: Array.isArray(after?.tags) ? after.tags : [],
        incomplete_technical_specs_depois:
          Array.isArray(after?.tags) && after.tags.includes("incomplete_technical_specs")
      });
    }
  );

  server.registerTool(
    "atualizar_titulo_anuncio",
    {
      description:
        "Pre-visualiza ou altera com seguranca o titulo de um anuncio da Stop Kar. Aceita MLB ou MLBU. Por padrao apenas simula; para gravar, confirmar=true, motivo e LISTING_WRITES_ENABLED=true sao obrigatorios.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB ou MLBU do anuncio."),
        titulo: z.string().min(1).max(60).describe("Novo titulo, com no maximo 60 caracteres."),
        aplicar_em_todos: z
          .boolean()
          .optional()
          .default(false)
          .describe("Se um MLBU estiver ligado a mais de um MLB, exige true para alterar todos os itens associados."),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, titulo, aplicar_em_todos, confirmar, motivo }) => {
      const novoTitulo = titulo.trim();
      if (!novoTitulo) {
        throw new Error("Informe um titulo nao vazio.");
      }
      if (novoTitulo.length > 60) {
        throw new Error("O titulo deve ter no maximo 60 caracteres.");
      }

      const resolved = await resolveListingReference(env, item_id);
      const allItems = resolved.items;
      if (allItems.length === 0) {
        throw new Error("Nenhum item foi encontrado para a referencia informada.");
      }

      if (allItems.length > 1 && !aplicar_em_todos) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          referencia: resolved.reference,
          user_product_id: resolved.user_product_id,
          mensagem:
            "Este MLBU esta ligado a mais de um MLB. Nenhuma alteracao foi feita. Revise os itens e reenvie com aplicar_em_todos=true somente se quiser alterar todos.",
          items: allItems.map((item: any) => ({
            id: item?.id ?? null,
            title: item?.title ?? null,
            status: item?.status ?? null,
            sold_quantity: item?.sold_quantity ?? null,
            listing_type_id: item?.listing_type_id ?? null,
            catalog_listing: item?.catalog_listing ?? false
          }))
        });
      }

      const selectedItems = allItems.length > 1 ? allItems : [allItems[0]];
      const blockedBySales = selectedItems.filter(
        (item: any) => Number(item?.sold_quantity ?? 0) > 0
      );

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        referencia: resolved.reference,
        reference_type: resolved.reference_type,
        user_product_id: resolved.user_product_id,
        novo_titulo: novoTitulo,
        quantidade_itens: selectedItems.length,
        escrita_anuncios_habilitada: listingWritesEnabled(env),
        items: selectedItems.map((item: any) => ({
          id: item?.id ?? null,
          title_atual: item?.title ?? null,
          status: item?.status ?? null,
          sold_quantity: item?.sold_quantity ?? null,
          listing_type_id: item?.listing_type_id ?? null,
          catalog_listing: item?.catalog_listing ?? false,
          pode_tentar_alterar_titulo: Number(item?.sold_quantity ?? 0) === 0
        })),
        erros_detalhes: resolved.errors.slice(0, 5)
      };

      if (blockedBySales.length > 0) {
        return textResult({
          ...preview,
          acao: "bloqueado_por_vendas",
          mensagem:
            "O Mercado Livre nao permite alterar o titulo de uma publicacao que ja possui vendas, salvo regras especificas de Loja Oficial. Nenhuma alteracao foi feita.",
          itens_bloqueados: blockedBySales.map((item: any) => ({
            id: item?.id ?? null,
            sold_quantity: item?.sold_quantity ?? null
          }))
        });
      }

      const changedItems = selectedItems.filter(
        (item: any) => String(item?.title || "") !== novoTitulo
      );
      if (changedItems.length === 0) {
        return textResult({
          ...preview,
          acao: "nenhuma_alteracao",
          mensagem: "O novo titulo e igual ao titulo atual."
        });
      }

      if (!confirmar) {
        return textResult(preview);
      }

      if (!motivo || motivo.trim().length < 5) {
        throw new Error(
          "Para gravar uma alteracao de titulo, informe um motivo objetivo com pelo menos 5 caracteres."
        );
      }

      requireListingWritesEnabled(env);

      const token = await loadToken(env);
      const scopes = String(token?.scope || "")
        .split(/\s+/)
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);
      if (!scopes.includes("write")) {
        throw new Error(
          "O token OAuth atual nao possui scope write. Reautorize a conta apos habilitar escrita da publicacao."
        );
      }

      const resultados: any[] = [];
      for (const item of changedItems) {
        const before = compactItem(item);
        const write = await meliWrite(
          env,
          "PUT",
          `/items/${encodeURIComponent(String(item.id))}`,
          { title: novoTitulo }
        );
        const afterItem = await meliGet(
          env,
          `/items/${encodeURIComponent(String(item.id))}`,
          { include_attributes: "all" }
        );
        const after = compactItem(afterItem);
        const audit_id = await recordListingAudit(env, {
          tipo: "listing_title_update",
          referencia: resolved.reference,
          user_product_id: resolved.user_product_id,
          item_id: item.id,
          motivo: motivo.trim(),
          antes: before,
          solicitado: { title: novoTitulo },
          depois: after,
          endpoint: write.path_used
        });
        resultados.push({
          item_id: item.id,
          audit_id,
          endpoint_utilizado: write.path_used,
          resposta_api: write.data,
          antes: before,
          depois: after
        });
      }

      return textResult({
        ...preview,
        acao: "gravado",
        resultados
      });
    }
  );

  server.registerTool(
    "editar_titulo_anuncio",
    {
      description:
        "Mostra preview do titulo de anuncio da Stop Kar por MLB ou MLBU. Somente grava o titulo do item com confirmar=true e motivo; nao altera Product Ads.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/).describe("Codigo MLB ou MLBU."),
        novo_titulo: z.string().optional().describe("Titulo proposto, com no maximo 60 caracteres."),
        confirmar: z.boolean().optional().default(false).describe("True para gravar depois de conferir o preview."),
        motivo: z.string().optional().describe("Justificativa obrigatoria para gravacao."),
        mlb_id: z.string().regex(/^MLB\d+$/).optional()
          .describe("MLB escolhido quando o MLBU corresponde a varios anuncios."),
        confirmar_ambiguidade: z.boolean().optional().default(false)
          .describe("Confirmacao explicita da escolha de mlb_id quando ha varios MLB."),
        permitir_com_vendas: z.boolean().optional().default(false)
          .describe("Permite tentar alterar titulo mesmo se o anuncio ja tiver vendas; a API do Mercado Livre ainda pode recusar.")
      }
    },
    async ({ item_id, novo_titulo, confirmar, motivo, mlb_id, confirmar_ambiguidade, permitir_com_vendas }) => {
      const title = novo_titulo?.trim();
      if (novo_titulo !== undefined && (!title || [...title].length > 60)) {
        throw new Error("O novo titulo deve ter de 1 a 60 caracteres.");
      }
      if (confirmar && (!title || !motivo?.trim())) {
        throw new Error("Para gravar, informe novo_titulo e motivo e use confirmar=true.");
      }

      const me = await meliGet(env, "/users/me");
      const sellerId = String(me?.id ?? "");
      if (!sellerId) throw new Error("Nao foi possivel identificar a conta vendedora autorizada.");
      const ids = await resolveTitleItems(env, item_id, sellerId);
      if (ids.length === 0) {
        return textResult({ item_id, mlbu: MLBU_ID.test(item_id) ? item_id : null,
          anuncios: [], alteracao_permitida: false, motivo_bloqueio: "Nenhum MLB associado a este MLBU na conta Stop Kar." });
      }
      if (mlb_id && !ids.includes(mlb_id)) {
        throw new Error("mlb_id nao pertence aos anuncios resolvidos para item_id.");
      }

      const items = await Promise.all(ids.map((id) => meliGet(env, `/items/${encodeURIComponent(id)}`)));
      const anuncios = items.map((item: any, index: number) => {
        const owner = String(item?.seller_id) === sellerId;
        const associated = !MLBU_ID.test(item_id) || item?.user_product_id === item_id;
        const noSales = Number(item?.sold_quantity) === 0;
        const statusAllowed = ["active", "paused"].includes(String(item?.status));
        const salesOverride = confirmar === true || permitir_com_vendas === true;
        const allowed =
          owner &&
          associated &&
          (noSales || salesOverride) &&
          statusAllowed &&
          typeof item?.title === "string";
        return {
          mlbu: MLBU_ID.test(item_id) ? item_id : item?.user_product_id ?? null,
          mlb: ids[index],
          titulo_atual: item?.title ?? null,
          sold_quantity: item?.sold_quantity ?? null,
          status: item?.status ?? null,
          alteracao_permitida: allowed,
          tentativa_com_vendas: !noSales && salesOverride,
          motivo_bloqueio: allowed ? null : !owner ? "Anuncio nao pertence a conta autorizada."
            : !associated ? "MLB nao confirma associacao ao MLBU."
            : !noSales ? "Anuncio ja possui vendas; use permitir_com_vendas=true somente se quiser tentar e deixar a API do Mercado Livre decidir."
            : !statusAllowed ? "Status do anuncio nao permite esta alteracao." : "Titulo atual indisponivel."
        };
      });
      const ambiguous = anuncios.length > 1;
      const selected = anuncios.find((entry) => entry.mlb === (mlb_id ?? (ambiguous ? "" : ids[0])));
      const preview = {
        item_id,
        mlbu: MLBU_ID.test(item_id) ? item_id : selected?.mlbu ?? null,
        mlb_resolvido: selected?.mlb ?? (ambiguous ? null : ids[0]),
        titulo_atual: selected?.titulo_atual ?? null,
        sold_quantity: selected?.sold_quantity ?? null,
        status: selected?.status ?? null,
        novo_titulo: title ?? null,
        anuncios,
        ambiguo: ambiguous,
        alteracao_permitida: Boolean(selected?.alteracao_permitida && (!ambiguous || confirmar_ambiguidade)),
        permitir_com_vendas: permitir_com_vendas === true,
        aviso_vendas:
          Number(selected?.sold_quantity ?? 0) > 0 && permitir_com_vendas === true
            ? "O anuncio ja possui vendas. A integracao tentara a alteracao, mas o Mercado Livre pode recusar conforme as regras da publicacao."
            : null,
        gravado: false
      };
      if (!confirmar) return textResult(preview);
      if (ambiguous && (!mlb_id || !confirmar_ambiguidade)) {
        throw new Error("MLBU possui varios MLB. Escolha mlb_id e informe confirmar_ambiguidade=true.");
      }
      if (!selected?.alteracao_permitida) {
        throw new Error(selected?.motivo_bloqueio ?? "Alteracao de titulo nao permitida.");
      }
      if (selected.titulo_atual === title) throw new Error("O novo titulo e igual ao titulo atual.");

      const auditId = crypto.randomUUID();
      const timestamp = new Date().toISOString();
      const audit = {
        id: auditId, timestamp, item_id, mlbu: selected.mlbu, mlb: selected.mlb,
        seller_id: sellerId, motivo: motivo!.trim(), antes: selected.titulo_atual,
        depois_solicitado: title, estado: "iniciado"
      };
      await recordTitleAudit(env, auditId, "before", audit);
      let after: string | null = null;
      try {
        const response = await putItemTitle(env, selected.mlb, title!);
        after = typeof response?.title === "string" ? response.title : title!;
        const updated = await meliGet(env, `/items/${encodeURIComponent(selected.mlb)}`);
        after = updated?.title ?? after;
        await recordTitleAudit(env, auditId, "after", {
          ...audit, estado: "concluido", depois: after,
          confirmado_na_api: updated?.title === title, concluido_em: new Date().toISOString()
        });
        return textResult({ ...preview, gravado: true, titulo_depois: after,
          confirmado_na_api: updated?.title === title, auditoria_id: auditId });
      } catch (error) {
        await recordTitleAudit(env, auditId, "after", {
          ...audit, estado: "erro_ou_resultado_incerto",
          depois: after, erro: error instanceof Error ? error.message : String(error),
          concluido_em: new Date().toISOString()
        });
        throw error;
      }
    }
  );


  server.registerTool(
    "editar_family_name_anuncio",
    {
      description:
        "Pre-visualiza ou altera o family_name de um User Product da Stop Kar. E o caminho correto para otimizar o nome/titulo no modelo MLBU. So grava com confirmar=true.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/).describe("Codigo MLB ou MLBU."),
        novo_family_name: z.string().min(1).max(60).describe("Novo family_name, ate 60 caracteres."),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, novo_family_name, confirmar, motivo }) => {
      const name = novo_family_name.trim();
      const resolved = await resolveListingReference(env, item_id);
      if (!resolved.user_product_id) {
        return textResult({
          acao: "bloqueado",
          item_id,
          mensagem:
            "Este anuncio nao esta no modelo User Product. Para ele, use a ferramenta de titulo tradicional."
        });
      }

      const items = resolved.items;
      const sold = items.filter((item: any) => Number(item?.sold_quantity ?? 0) > 0);
      const currentNames = [...new Set(items.map((item: any) => String(item?.family_name ?? "")).filter(Boolean))];

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item_id,
        user_product_id: resolved.user_product_id,
        novo_family_name: name,
        family_names_atuais: currentNames,
        condicoes_venda: items.map((item: any) => ({
          mlb: item?.id ?? null,
          sold_quantity: item?.sold_quantity ?? null,
          status: item?.status ?? null,
          family_name: item?.family_name ?? null
        })),
        alteracao_permitida: sold.length === 0,
        escrita_anuncios_habilitada: listingWritesEnabled(env)
      };

      if (sold.length > 0) {
        return textResult({
          ...preview,
          acao: "bloqueado_por_vendas",
          mensagem:
            "O Mercado Livre so permite atualizar family_name quando nenhuma condicao de venda do User Product possui vendas.",
          itens_com_vendas: sold.map((item: any) => ({
            mlb: item?.id ?? null,
            sold_quantity: item?.sold_quantity ?? null
          }))
        });
      }

      if (currentNames.length === 1 && currentNames[0] === name) {
        return textResult({ ...preview, acao: "nenhuma_alteracao" });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para gravar o family_name, informe um motivo com pelo menos 5 caracteres.");
      }

      requireListingWritesEnabled(env);
      const first = items[0];
      const familyId = first?.family_id;
      if (!familyId) {
        throw new Error("O anuncio nao informou family_id; nenhuma alteracao foi feita.");
      }

      // No modelo User Products atual, o endpoint dedicado de familia e o caminho
      // preferencial para editar family_name. Antes da gravacao, validamos quantos
      // User Products pertencem a familia para evitar alterar produtos nao revisados.
      const familyMembers = await meliGet(
        env,
        `/user-products-families/${encodeURIComponent(String(familyId))}/user-products`
      );
      const userProductsIds = Array.isArray(familyMembers?.user_products_ids)
        ? familyMembers.user_products_ids.map(String)
        : [];

      if (
        userProductsIds.length > 1 &&
        !(
          userProductsIds.length === 1 &&
          userProductsIds[0] === String(resolved.user_product_id)
        )
      ) {
        return textResult({
          ...preview,
          acao: "bloqueado_familia_compartilhada",
          family_id: familyId,
          user_products_ids: userProductsIds,
          mensagem:
            "Este family_name e compartilhado por mais de um User Product. A ferramenta bloqueou a gravacao para nao alterar outros produtos sem revisao."
        });
      }

      const before = items.map((item: any) => compactItem(item));
      const write = await meliWrite(
        env,
        "PUT",
        `/user-products-families/${encodeURIComponent(String(familyId))}`,
        { family_name: name }
      );

      // A propagacao do family_name/titulo para os itens pode ser assincrona.
      // Consultamos imediatamente a familia e o item, mas informamos o estado real
      // retornado pela API em vez de assumir que ja propagou.
      const familyAfter = await meliGet(
        env,
        `/user-products-families/${encodeURIComponent(String(familyId))}`
      );
      const afterResolved = await resolveListingReference(env, resolved.user_product_id);
      const after = afterResolved.items.map((item: any) => compactItem(item));
      const audit_id = await recordOperationAudit(env, "listing:family:audit", {
        tipo: "family_name_update",
        referencia: item_id,
        user_product_id: resolved.user_product_id,
        family_id: familyId,
        motivo: motivo.trim(),
        solicitado: { family_name: name },
        antes: before,
        familia_depois: familyAfter,
        depois: after,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        family_id: familyId,
        endpoint_utilizado: write.path_used,
        family_name_confirmado_na_familia: familyAfter?.family_name ?? null,
        propagacao_para_itens_pode_ser_assincrona: true,
        depois: after.map((item: any) => ({
          mlb: item.id,
          family_name: item.family_name ?? null,
          title: item.title ?? null
        }))
      });
    }
  );

  server.registerTool(
    "atualizar_preco_anuncio",
    {
      description:
        "Pre-visualiza ou altera o preco base de um anuncio da Stop Kar. Aceita MLB ou MLBU; quando um MLBU possui varios MLB, exige mlb_id. Nao mexe em promocoes.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/),
        novo_preco: z.number().positive(),
        mlb_id: z.string().regex(/^MLB\d+$/).optional(),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, novo_preco, mlb_id, confirmar, motivo }) => {
      const chosen = await chooseListingForWrite(env, item_id, mlb_id);
      if (!chosen.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem: "Este MLBU possui varios MLB. Escolha o mlb_id da condicao de venda que tera o preco alterado.",
          items: chosen.resolved.items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null,
            price: item?.price ?? null,
            listing_type_id: item?.listing_type_id ?? null,
            status: item?.status ?? null
          }))
        });
      }

      const item = chosen.selected;
      const promos = await getItemPromotions(env, String(item.id));
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item_id,
        mlb: item.id,
        titulo: item.title ?? null,
        preco_atual: item.price ?? null,
        novo_preco: Number(novo_preco),
        promocoes_atuais: promos.map((entry: any) => compactPromotionItem(entry)),
        aviso:
          promos.length > 0
            ? "O anuncio possui promocao/oferta. Revise o efeito da mudanca no preco base antes de confirmar."
            : null,
        escrita_anuncios_habilitada: listingWritesEnabled(env)
      };

      if (Number(item.price) === Number(novo_preco)) {
        return textResult({ ...preview, acao: "nenhuma_alteracao" });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para alterar o preco, informe um motivo com pelo menos 5 caracteres.");
      }

      requireListingWritesEnabled(env);
      const before = compactItem(item);
      const write = await meliWrite(
        env,
        "PUT",
        `/items/${encodeURIComponent(String(item.id))}`,
        { price: Number(novo_preco) }
      );
      const afterRaw = await meliGet(env, `/items/${encodeURIComponent(String(item.id))}`, {
        include_attributes: "all"
      });
      const after = compactItem(afterRaw);
      const confirmado = Number(after.price) === Number(novo_preco);
      const audit_id = await recordOperationAudit(env, "listing:price:audit", {
        tipo: "price_update",
        item_id: item.id,
        motivo: motivo.trim(),
        solicitado: { price: Number(novo_preco) },
        antes: before,
        depois: after,
        confirmado_na_api: confirmado,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: confirmado ? "gravado" : "nao_confirmado",
        audit_id,
        endpoint_utilizado: write.path_used,
        preco_depois: after.price ?? null,
        confirmado_na_api: confirmado,
        observacao:
          confirmado
            ? null
            : "O Mercado Livre respondeu a requisicao, mas o preco consultado depois nao corresponde ao valor solicitado. Verifique automacao de precos ou regras da oferta."
      });
    }
  );

  server.registerTool(
    "editar_descricao_anuncio",
    {
      description:
        "Pre-visualiza ou substitui a descricao plain_text de um anuncio da Stop Kar. Aceita MLB ou MLBU; MLBU com varios MLB exige mlb_id.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/),
        nova_descricao: z.string().min(1).max(50000),
        mlb_id: z.string().regex(/^MLB\d+$/).optional(),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, nova_descricao, mlb_id, confirmar, motivo }) => {
      const chosen = await chooseListingForWrite(env, item_id, mlb_id);
      if (!chosen.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem: "Este MLBU possui varios MLB. Escolha o mlb_id cuja descricao sera substituida.",
          items: chosen.resolved.items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null,
            status: item?.status ?? null
          }))
        });
      }
      const item = chosen.selected;
      let currentDescription: any = null;
      try {
        currentDescription = await meliGet(
          env,
          `/items/${encodeURIComponent(String(item.id))}/description`
        );
      } catch {}

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item_id,
        mlb: item.id,
        titulo: item.title ?? null,
        descricao_atual: currentDescription?.plain_text ?? null,
        nova_descricao,
        escrita_anuncios_habilitada: listingWritesEnabled(env)
      };
      if ((currentDescription?.plain_text ?? "") === nova_descricao) {
        return textResult({ ...preview, acao: "nenhuma_alteracao" });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para alterar a descricao, informe um motivo com pelo menos 5 caracteres.");
      }

      requireListingWritesEnabled(env);
      const write = await meliWrite(
        env,
        "PUT",
        `/items/${encodeURIComponent(String(item.id))}/description?api_version=2`,
        { plain_text: nova_descricao }
      );
      const after = await meliGet(
        env,
        `/items/${encodeURIComponent(String(item.id))}/description`
      );
      const audit_id = await recordOperationAudit(env, "listing:description:audit", {
        tipo: "description_update",
        item_id: item.id,
        motivo: motivo.trim(),
        antes: currentDescription?.plain_text ?? null,
        solicitado: nova_descricao,
        depois: after?.plain_text ?? null,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        descricao_depois: after?.plain_text ?? null
      });
    }
  );

  server.registerTool(
    "gerenciar_promocao_damiao",
    {
      description:
        "Adiciona, atualiza ou remove um anuncio de uma SELLER_CAMPAIGN da Stop Kar. Mantem compatibilidade com a campanha SK pecas C-MLB5661788, mas aceita promotion_id de outra campanha do vendedor. Sempre faz preview e exige confirmacao para gravar.",
      inputSchema: {
        item_id: z.string().min(4),
        acao: z.enum(["adicionar_ou_atualizar", "remover"]),
        deal_price: z.number().positive().optional(),
        promotion_id: z.string().min(2).optional().default("C-MLB5661788"),
        mlb_id: z.string().min(4).optional(),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, acao, deal_price, promotion_id, mlb_id, confirmar, motivo }) => {
      if (!/^(MLB|MLBU)\d+$/.test(item_id)) throw new Error("item_id deve ser um codigo MLB ou MLBU valido.");
      if (mlb_id && !/^MLB\d+$/.test(mlb_id)) throw new Error("mlb_id deve ser um codigo MLB valido.");
      const promotionId = String(promotion_id || "C-MLB5661788");
      const chosen = await chooseListingForWrite(env, item_id, mlb_id);
      if (!chosen.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem: "Este MLBU possui varios MLB. Escolha mlb_id para a promocao.",
          items: chosen.resolved.items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null,
            price: item?.price ?? null
          }))
        });
      }
      const item = chosen.selected;

      if (promotionId === "B2B_PXQ") {
        if (acao !== "adicionar_ou_atualizar") {
          throw new Error("Modo B2B_PXQ aceita somente adicionar_ou_atualizar.");
        }

        const sellerSku = String(getSellerSku(item) ?? "").trim();
        if (!sellerSku) {
          return textResult({
            acao: "bloqueado_sem_sku",
            mlb: item.id,
            titulo: item.title ?? null,
            mensagem: "Anuncio sem SKU para localizar custo na Tray. Nenhuma alteracao foi feita."
          });
        }

        const trayResponse = await trayGet(env, "products", {
          reference: sellerSku,
          limit: "20"
        });
        const exactProducts = trayProductRows(trayResponse)
          .map((row: any) => trayProductObject(row))
          .filter((product: any) => String(product?.reference ?? "").trim() === sellerSku);

        const manualCost = Number(deal_price);
        const manualCostAuthorized =
          Number.isFinite(manualCost) &&
          manualCost > 0 &&
          /custo\s+manual\s+autorizado/i.test(String(motivo ?? ""));

        let productCost = NaN;
        let costSource = "tray_sku";

        if (exactProducts.length === 1) {
          productCost = Number(exactProducts[0]?.cost_price);
        }

        if ((!Number.isFinite(productCost) || productCost <= 0) && manualCostAuthorized) {
          productCost = manualCost;
          costSource = "custo_manual_autorizado";
        }

        if (!Number.isFinite(productCost) || productCost <= 0) {
          return textResult({
            acao: "bloqueado_custo_tray",
            mlb: item.id,
            sku: sellerSku,
            mensagem:
              exactProducts.length !== 1
                ? "SKU ausente ou duplicado na Tray. Para usar custo manual no B2B, informe deal_price com o custo e registre 'custo manual autorizado' no motivo."
                : "Custo Tray invalido. Para usar custo manual no B2B, informe deal_price com o custo e registre 'custo manual autorizado' no motivo."
          });
        }

        const pricesBefore = await meliGet(
          env,
          `/items/${encodeURIComponent(String(item.id))}/prices`,
          { display_version: "true" },
          { "show-all-prices": "true" }
        );

        const version = Number(pricesBefore?.version);
        if (!Number.isFinite(version)) {
          throw new Error("Mercado Livre nao retornou a versao atual de precos do item.");
        }

        const standardPrices = Array.isArray(pricesBefore?.prices) ? pricesBefore.prices : [];
        const standardNode =
          standardPrices.find((entry: any) => {
            const contexts = Array.isArray(entry?.conditions?.context_restrictions)
              ? entry.conditions.context_restrictions
              : [];
            return String(entry?.type ?? "").toLowerCase() === "standard" && contexts.length === 0;
          }) ??
          standardPrices.find((entry: any) => String(entry?.type ?? "").toLowerCase() === "standard") ??
          null;

        const standardAmount = Number(standardNode?.amount ?? item?.price ?? item?.base_price);
        if (!Number.isFinite(standardAmount) || standardAmount <= 0) {
          throw new Error("Preco standard invalido para configurar B2B.");
        }

        const recommendationWrite = await meliWrite(
          env,
          "POST",
          "/prices-per-quantity/v1/recommendations",
          {
            item_id: String(item.id),
            range_item_quantities: [2, 5, 10],
            price: {
              standard_amount: standardAmount,
              currency: String(item?.currency_id ?? "BRL")
            }
          }
        );

        const recommendationData = recommendationWrite.data;
        const recommendations = Array.isArray(recommendationData?.recommendations)
          ? recommendationData.recommendations
          : [];
        const salePriceAmount = Number(
          recommendationData?.price?.sale_price_amount ??
          recommendationData?.price?.standard_amount ??
          standardAmount
        );

        let adsActive = false;
        try {
          const advertiser = await getProductAdsAdvertiser(env);
          const groups = await getProductAdsAdGroupsForItem(env, advertiser, String(item.id));
          adsActive = groups.some(
            (group: any) => String(group?.status ?? "").toLowerCase() === "active"
          );
        } catch {}

        const adsReservePct = adsActive ? 10 : 0;
        const desiredByQuantity = new Map<number, number>([
          [2, 3],
          [5, 5],
          [10, 7]
        ]);

        const me = await meliGet(env, "/users/me");
        const siteId = String(me?.site_id || "MLB");
        const stock = Number(item?.available_quantity ?? 0);
        const analyses: any[] = [];
        const safeRows: any[] = [];
        let previousConfiguredPercentage = 0;

        for (const recommendation of recommendations) {
          const quantity = Number(recommendation?.quantity);
          const recommendedPct = Number(recommendation?.discount?.percentage);
          const recommendedAmount = Number(recommendation?.amount);
          const desiredPct = desiredByQuantity.get(quantity);
          const incoherent = Boolean(recommendation?.is_incoherent_quantity);

          if (!desiredPct || !Number.isFinite(recommendedPct) || recommendedPct <= 0) continue;

          const pctByRecommendedAmount =
            Number.isFinite(recommendedAmount) && recommendedAmount > 0 && salePriceAmount > 0
              ? Math.ceil(
                  (100 * (1 - Math.max(0, recommendedAmount - 0.01) / salePriceAmount)) * 100
                ) / 100
              : 0;

          let configuredPct = Math.max(
            desiredPct,
            Number((Math.ceil(recommendedPct * 100) / 100 + 0.03).toFixed(2)),
            pctByRecommendedAmount,
            previousConfiguredPercentage > 0 ? Number((previousConfiguredPercentage + 0.01).toFixed(2)) : 0
          );
          configuredPct = Number(configuredPct.toFixed(2));

          const unitPrice = Number(
            (salePriceAmount * (1 - configuredPct / 100)).toFixed(2)
          );

          const feeData = await meliGet(
            env,
            `/sites/${encodeURIComponent(siteId)}/listing_prices`,
            {
              price: String(unitPrice),
              category_id: String(item?.category_id ?? ""),
              listing_type_id: String(item?.listing_type_id ?? "gold_special"),
              currency_id: String(item?.currency_id ?? "BRL"),
              logistic_type: String(item?.shipping?.logistic_type ?? "cross_docking"),
              shipping_mode: String(item?.shipping?.mode ?? "me2"),
              channel: "marketplace"
            }
          );

          const feeEntries = Array.isArray(feeData) ? feeData : feeData ? [feeData] : [];
          const feeSelected =
            feeEntries.find((entry: any) => entry?.listing_type_id === item?.listing_type_id) ??
            feeEntries[0] ??
            null;
          const saleFee = Number(feeSelected?.sale_fee_amount);

          const shippingTotal = Number(recommendation?.shipping?.cost);
          const shippingPerUnit =
            Number.isFinite(shippingTotal) && quantity > 0
              ? shippingTotal / quantity
              : NaN;

          const tax = unitPrice * 0.11;
          const adsReserve = unitPrice * (adsReservePct / 100);
          const profit =
            unitPrice -
            productCost -
            (Number.isFinite(saleFee) ? saleFee : 0) -
            (Number.isFinite(shippingPerUnit) ? shippingPerUnit : 0) -
            tax -
            adsReserve;
          const margin = unitPrice > 0 ? (profit / unitPrice) * 100 : -Infinity;

          const stockBlocked = Number.isFinite(stock) && stock > 0 && quantity > stock;
          const safe =
            !incoherent &&
            !stockBlocked &&
            Number.isFinite(saleFee) &&
            Number.isFinite(shippingPerUnit) &&
            Number.isFinite(margin) &&
            margin >= 10;

          const row = {
            quantidade: quantity,
            percentual_recomendado: Number(recommendedPct.toFixed(4)),
            percentual_configurar: configuredPct,
            preco_vigente_referencia: Number(salePriceAmount.toFixed(2)),
            preco_b2b_unitario: unitPrice,
            custo_produto_unitario: Number(productCost.toFixed(2)),
            comissao_unitaria: Number.isFinite(saleFee) ? Number(saleFee.toFixed(2)) : null,
            frete_total_recomendado: Number.isFinite(shippingTotal)
              ? Number(shippingTotal.toFixed(2))
              : null,
            frete_unitario_estimado: Number.isFinite(shippingPerUnit)
              ? Number(shippingPerUnit.toFixed(2))
              : null,
            imposto_unitario: Number(tax.toFixed(2)),
            reserva_ads_percentual: adsReservePct,
            reserva_ads_unitaria: Number(adsReserve.toFixed(2)),
            lucro_unitario_estimado: Number(profit.toFixed(2)),
            margem_estimada_percentual: Number.isFinite(margin)
              ? Number(margin.toFixed(2))
              : null,
            estoque_atual: stock,
            seguro: safe,
            motivo_bloqueio: incoherent
              ? "quantidade_incoerente_no_Mercado_Livre"
              : stockBlocked
                ? "estoque_atual_insuficiente_para_a_faixa"
                : !Number.isFinite(saleFee)
                  ? "comissao_indisponivel"
                  : !Number.isFinite(shippingPerUnit)
                    ? "frete_recomendado_indisponivel"
                    : !Number.isFinite(margin) || margin < 10
                      ? "margem_abaixo_de_10"
                      : null
          };

          analyses.push(row);
          if (safe) {
            safeRows.push(row);
            previousConfiguredPercentage = configuredPct;
          }
        }

        const preview = {
          acao: confirmar ? "gravar_b2b" : "simulacao_b2b",
          mlb: item.id,
          titulo: item.title ?? null,
          sku: sellerSku,
          custo_produto: Number(productCost.toFixed(2)),
          fonte_custo: costSource,
          estoque_atual: stock,
          preco_standard: Number(standardAmount.toFixed(2)),
          preco_vigente_referencia: Number(salePriceAmount.toFixed(2)),
          ads_ativo: adsActive,
          reserva_ads_percentual: adsReservePct,
          politica_stop_kar: {
            quantidade_2: "minimo 3% OFF",
            quantidade_5: "minimo 5% OFF",
            quantidade_10: "minimo 7% OFF",
            margem_minima: "10%"
          },
          analise_faixas: analyses,
          faixas_seguras: safeRows
        };

        if (!confirmar) return textResult(preview);

        if (!motivo || motivo.trim().length < 5) {
          throw new Error("Para configurar B2B, informe um motivo com pelo menos 5 caracteres.");
        }
        if (safeRows.length === 0) {
          return textResult({
            ...preview,
            acao: "bloqueado_sem_faixa_segura",
            mensagem: "Nenhuma faixa preserva margem minima de 10%. Nenhum preco B2B foi alterado."
          });
        }

        requireListingWritesEnabled(env);

        const existingPxq = Array.isArray(pricesBefore?.price_per_quantity)
          ? pricesBefore.price_per_quantity
          : [];
        const existingByQuantity = new Map<number, any>();
        for (const row of existingPxq) {
          const q = Number(row?.conditions?.min_purchase_unit);
          if (Number.isFinite(q)) existingByQuantity.set(q, row);
        }

        const payloadRows = safeRows.map((row: any) => {
          const existing = existingByQuantity.get(Number(row.quantidade));
          return {
            ...(existing?.id ? { id: existing.id } : {}),
            type: "discount_percentage",
            percentage: Number(row.percentual_configurar),
            conditions: {
              context_restrictions: ["channel_marketplace", "user_type_business"],
              min_purchase_unit: Number(row.quantidade),
              eligible: true
            }
          };
        });

        const write = await meliWrite(
          env,
          "POST",
          `/items/${encodeURIComponent(String(item.id))}/prices/price-per-quantity?remove-absolute-pxq=true`,
          { price_per_quantity: payloadRows },
          { "X-Version": String(version) }
        );

        const after = await meliGet(
          env,
          `/items/${encodeURIComponent(String(item.id))}/prices`,
          { display_version: "true" },
          { "show-all-prices": "true" }
        );

        const audit_id = await recordOperationAudit(env, "pricing:b2b:audit", {
          tipo: "b2b_pxq_via_compat_tool",
          item_id: item.id,
          sku: sellerSku,
          motivo: motivo.trim(),
          custo_produto: Number(productCost.toFixed(2)),
          fonte_custo: costSource,
          analise_faixas: analyses,
          solicitado: payloadRows,
          antes: existingPxq,
          depois: after?.price_per_quantity ?? null,
          endpoint: write.path_used
        });

        return textResult({
          ...preview,
          acao: "gravado_b2b",
          audit_id,
          endpoint_utilizado: write.path_used,
          configurado: payloadRows,
          pxq_depois: after?.price_per_quantity ?? null
        });
      }

      if (acao === "adicionar_ou_atualizar" && !(Number(deal_price) > 0)) {
        throw new Error("Informe deal_price para adicionar ou atualizar a campanha.");
      }

      const campaign = await meliGet(
        env,
        `/seller-promotions/promotions/${encodeURIComponent(promotionId)}`,
        { promotion_type: "SELLER_CAMPAIGN", app_version: "v2" }
      );
      const campaignType = String(campaign?.type ?? campaign?.promotion_type ?? "SELLER_CAMPAIGN").toUpperCase();
      if (campaignType !== "SELLER_CAMPAIGN") {
        throw new Error("Protecao Stop Kar: promotion_id informado nao e uma SELLER_CAMPAIGN.");
      }

      const promos = await getItemPromotions(env, String(item.id));
      const target = promos.find(
        (entry: any) =>
          promotionIdOf(entry) === promotionId &&
          String(entry?.type ?? entry?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN"
      );
      const otherSellerCampaigns = promos.filter(
        (entry: any) =>
          String(entry?.type ?? entry?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN" &&
          promotionIdOf(entry) !== promotionId &&
          ["started", "pending", "candidate"].includes(String(entry?.status ?? ""))
      );

      const preview = {
        acao_solicitada: acao,
        gravar: confirmar === true,
        promotion_id: promotionId,
        promotion_name: campaign?.name ?? null,
        promotion_status: campaign?.status ?? null,
        mlb: item.id,
        titulo: item.title ?? null,
        preco_base: item.price ?? null,
        deal_price: deal_price ?? null,
        ja_esta_na_campanha: Boolean(target),
        oferta_atual: target ? compactPromotionItem(target) : null,
        outras_campanhas_vendedor: otherSellerCampaigns.map((entry: any) => compactPromotionItem(entry)),
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };

      if (acao === "remover" && !target) {
        return textResult({ ...preview, acao: "nenhuma_alteracao" });
      }
      if (!confirmar) return textResult({ ...preview, acao: "simulacao" });
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para alterar a promocao, informe um motivo com pelo menos 5 caracteres.");
      }

      requirePromotionWritesEnabled(env);
      const seller = await meliGet(env, "/users/me");
      const sellerId = String(seller?.id ?? "");
      if (!sellerId) throw new Error("Nao foi possivel identificar o seller_id da conta.");

      const campaignItems = await meliGet(
        env,
        `/seller-promotions/promotions/${encodeURIComponent(promotionId)}/items`,
        {
          promotion_type: "SELLER_CAMPAIGN",
          item_id: String(item.id),
          app_version: "v2"
        }
      );
      const scopedResults = Array.isArray(campaignItems?.results) ? campaignItems.results : [];
      const scopedItem = scopedResults.find((entry: any) => String(entry?.id) === String(item.id));
      if (acao === "adicionar_ou_atualizar" && !scopedItem) {
        return textResult({
          ...preview,
          acao: "bloqueado_sem_candidato",
          mensagem:
            "O item nao apareceu no escopo da campanha informada no momento da gravacao. Nenhuma alteracao foi feita."
        });
      }

      let write;
      if (acao === "remover") {
        write = await meliSellerPromotionWrite(
          env,
          "DELETE",
          String(item.id),
          sellerId,
          undefined,
          {
            promotion_type: "SELLER_CAMPAIGN",
            promotion_id: promotionId,
            offer_id: String(item.id)
          }
        );
      } else {
        const targetStatus = String(target?.status ?? "").toLowerCase();
        const method: MeliWriteMethod =
          ["started", "pending"].includes(targetStatus) ? "PUT" : "POST";
        write = await meliSellerPromotionWrite(
          env,
          method,
          String(item.id),
          sellerId,
          {
            promotion_id: promotionId,
            promotion_type: "SELLER_CAMPAIGN",
            deal_price: Number(deal_price)
          }
        );
      }

      const afterPromos = await getItemPromotions(env, String(item.id));
      const audit_id = await recordOperationAudit(env, "promotion:seller-campaign:audit", {
        tipo: "seller_campaign_item_update",
        item_id: item.id,
        promotion_id: promotionId,
        acao,
        deal_price: deal_price ?? null,
        motivo: motivo.trim(),
        antes: promos.map((entry: any) => compactPromotionItem(entry)),
        depois: afterPromos.map((entry: any) => compactPromotionItem(entry)),
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        fluxo_api: write.flow ?? "local_v2",
        promocoes_depois: afterPromos.map((entry: any) => compactPromotionItem(entry))
      });
    }
  );

  server.registerTool(
    "duplicar_campanha_vendedor",
    {
      description:
        "Duplica itens iniciados de uma SELLER_CAMPAIGN para outra SELLER_CAMPAIGN, preservando o preco promocional da origem e sem remover ou alterar a campanha de origem. Processa em lotes seguros com preview e confirmacao.",
      inputSchema: {
        source_promotion_id: z.string().min(2),
        target_promotion_id: z.string().min(2),
        limite_lote: z.number().int().min(1).max(25).optional().default(20),
        search_after: z.string().min(1).optional(),
        item_ids: z.array(z.string().min(4)).min(1).max(5).optional()
          .describe("MLBs especificos ja validados para duplicar; quando informado, ignora paginacao generica."),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ source_promotion_id, target_promotion_id, limite_lote, search_after, item_ids, confirmar, motivo }) => {
      if (Array.isArray(item_ids) && item_ids.some((id: string) => !/^MLB\d+$/.test(id))) {
        throw new Error("item_ids deve conter somente codigos MLB validos.");
      }
      const sourceId = String(source_promotion_id);
      const targetId = String(target_promotion_id);
      if (sourceId === targetId) {
        throw new Error("A campanha de origem e destino devem ser diferentes.");
      }

      const [sourceCampaign, targetCampaign] = await Promise.all([
        meliGet(
          env,
          `/seller-promotions/promotions/${encodeURIComponent(sourceId)}`,
          { promotion_type: "SELLER_CAMPAIGN", app_version: "v2" }
        ),
        meliGet(
          env,
          `/seller-promotions/promotions/${encodeURIComponent(targetId)}`,
          { promotion_type: "SELLER_CAMPAIGN", app_version: "v2" }
        )
      ]);

      const sourceType = String(sourceCampaign?.type ?? sourceCampaign?.promotion_type ?? "SELLER_CAMPAIGN").toUpperCase();
      const targetType = String(targetCampaign?.type ?? targetCampaign?.promotion_type ?? "SELLER_CAMPAIGN").toUpperCase();
      if (sourceType !== "SELLER_CAMPAIGN" || targetType !== "SELLER_CAMPAIGN") {
        throw new Error("Protecao Stop Kar: origem e destino precisam ser SELLER_CAMPAIGN.");
      }

      let sourcePage: any = null;
      let sourceItems: any[] = [];

      if (Array.isArray(item_ids) && item_ids.length > 0) {
        const explicitRows = await Promise.all(
          item_ids.map(async (itemId: string) => {
            const data = await meliGet(
              env,
              `/seller-promotions/promotions/${encodeURIComponent(sourceId)}/items`,
              {
                promotion_type: "SELLER_CAMPAIGN",
                status: "started",
                item_id: itemId,
                app_version: "v2"
              }
            );
            const rows = Array.isArray(data?.results) ? data.results : [];
            return rows.find((row: any) => String(row?.id) === String(itemId)) ?? null;
          })
        );
        sourceItems = explicitRows
          .filter(Boolean)
          .filter((entry: any) => Number(entry?.price ?? entry?.deal_price) > 0);
      } else {
        sourcePage = await meliGet(
          env,
          `/seller-promotions/promotions/${encodeURIComponent(sourceId)}/items`,
          {
            promotion_type: "SELLER_CAMPAIGN",
            status: "started",
            app_version: "v2",
            limit: String(Math.min(50, Math.max(1, Number(limite_lote ?? 20)))),
            search_after
          }
        );
        sourceItems = (Array.isArray(sourcePage?.results) ? sourcePage.results : [])
          .filter((entry: any) => Number(entry?.price ?? entry?.deal_price) > 0)
          .slice(0, Number(limite_lote ?? 20));
      }

      const targetChecks = await Promise.all(
        sourceItems.map(async (entry: any) => {
          const itemId = String(entry?.id ?? "");
          const targetScope = await meliGet(
            env,
            `/seller-promotions/promotions/${encodeURIComponent(targetId)}/items`,
            {
              promotion_type: "SELLER_CAMPAIGN",
              item_id: itemId,
              app_version: "v2"
            }
          );
          const candidates = Array.isArray(targetScope?.results) ? targetScope.results : [];
          const targetEntry = candidates.find((row: any) => String(row?.id) === itemId);
          return {
            item_id: itemId,
            source_price: Number(entry?.price ?? entry?.deal_price),
            source_original_price: entry?.original_price ?? null,
            target_candidate: Boolean(targetEntry),
            target_status: targetEntry?.status ?? null,
            target_min_price: targetEntry?.min_discounted_price ?? null,
            target_max_price: targetEntry?.max_discounted_price ?? null,
            target_suggested_price: targetEntry?.suggested_discounted_price ?? null
          };
        })
      );

      const eligible = targetChecks.filter((row: any) => {
        if (!row.target_candidate || !(row.source_price > 0)) return false;
        if (row.target_min_price != null && row.source_price < Number(row.target_min_price)) return false;
        if (row.target_max_price != null && row.source_price > Number(row.target_max_price)) return false;
        return true;
      });

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        origem: {
          id: sourceId,
          name: sourceCampaign?.name ?? null,
          status: sourceCampaign?.status ?? null
        },
        destino: {
          id: targetId,
          name: targetCampaign?.name ?? null,
          status: targetCampaign?.status ?? null
        },
        lote: {
          solicitado: Number(limite_lote ?? 20),
          encontrados_origem: sourceItems.length,
          elegiveis_destino: eligible.length,
          ignorados: targetChecks.length - eligible.length,
          next_search_after:
            sourcePage?.searchAfter ?? sourcePage?.search_after ?? sourcePage?.paging?.searchAfter ?? null,
          item_ids_explicitos: Array.isArray(item_ids) ? item_ids : null
        },
        itens: targetChecks,
        garantia:
          "A ferramenta somente adiciona/atualiza no destino. Nao remove nem altera a campanha de origem.",
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };

      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para duplicar a campanha, informe um motivo com pelo menos 5 caracteres.");
      }
      requirePromotionWritesEnabled(env);

      const seller = await meliGet(env, "/users/me");
      const sellerId = String(seller?.id ?? "");
      if (!sellerId) throw new Error("Nao foi possivel identificar o seller_id da conta.");

      const resultados: any[] = [];
      for (const row of eligible) {
        try {
          const write = await meliSellerPromotionWrite(
            env,
            "POST",
            row.item_id,
            sellerId,
            {
              promotion_id: targetId,
              promotion_type: "SELLER_CAMPAIGN",
              deal_price: Number(row.source_price)
            }
          );
          const afterPromos = await getItemPromotions(env, row.item_id);
          const targetAfter = afterPromos.find(
            (entry: any) =>
              promotionIdOf(entry) === targetId &&
              String(entry?.type ?? entry?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN"
          );
          resultados.push({
            item_id: row.item_id,
            status: targetAfter ? "gravado" : "nao_confirmado",
            deal_price: row.source_price,
            target_after: targetAfter ? compactPromotionItem(targetAfter) : null,
            endpoint: write.path_used
          });
        } catch (error) {
          resultados.push({
            item_id: row.item_id,
            status: "erro",
            deal_price: row.source_price,
            erro: error instanceof Error ? error.message : String(error)
          });
        }
      }

      const audit_id = await recordOperationAudit(env, "promotion:campaign-duplicate:audit", {
        tipo: "seller_campaign_duplicate_batch",
        source_promotion_id: sourceId,
        target_promotion_id: targetId,
        motivo: motivo.trim(),
        itens: resultados
      });

      return textResult({
        ...preview,
        acao: "processado",
        audit_id,
        resultados,
        resumo: {
          gravados: resultados.filter((row: any) => row.status === "gravado").length,
          nao_confirmados: resultados.filter((row: any) => row.status === "nao_confirmado").length,
          erros: resultados.filter((row: any) => row.status === "erro").length
        }
      });
    }
  );

  server.registerTool(
    "remover_item_promocao",
    {
      description:
        "Remove explicitamente um item de uma promocao informada. Util para retirar anuncios de campanhas antigas como Elevate sem tocar na campanha Damiao por engano.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/),
        promotion_id: z.string().min(2),
        promotion_type: z.string().min(2).default("SELLER_CAMPAIGN"),
        mlb_id: z.string().regex(/^MLB\d+$/).optional(),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, promotion_id, promotion_type, mlb_id, confirmar, motivo }) => {
      if (promotion_id === "C-MLB5661788") {
        throw new Error("Para remover da campanha Damiao, use gerenciar_promocao_damiao.");
      }
      const chosen = await chooseListingForWrite(env, item_id, mlb_id);
      if (!chosen.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem: "Escolha o mlb_id cuja oferta sera removida.",
          items: chosen.resolved.items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null
          }))
        });
      }
      const item = chosen.selected;
      const promos = await getItemPromotions(env, String(item.id));
      const existing = promos.find(
        (entry: any) =>
          promotionIdOf(entry) === promotion_id &&
          String(entry?.type ?? entry?.promotion_type ?? "").toUpperCase() === promotion_type.toUpperCase()
      );
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        mlb: item.id,
        promotion_id,
        promotion_type: promotion_type.toUpperCase(),
        oferta_atual: existing ? compactPromotionItem(existing) : null,
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };
      if (!existing) return textResult({ ...preview, acao: "nenhuma_alteracao" });
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para remover a promocao, informe um motivo com pelo menos 5 caracteres.");
      }

      requirePromotionWritesEnabled(env);
      const write = await meliWrite(
        env,
        "DELETE",
        `/seller-promotions/items/${encodeURIComponent(String(item.id))}?promotion_type=${encodeURIComponent(promotion_type.toUpperCase())}&promotion_id=${encodeURIComponent(promotion_id)}&app_version=v2`
      );
      const afterPromos = await getItemPromotions(env, String(item.id));
      const audit_id = await recordOperationAudit(env, "promotion:remove:audit", {
        tipo: "promotion_item_remove",
        item_id: item.id,
        promotion_id,
        promotion_type: promotion_type.toUpperCase(),
        motivo: motivo.trim(),
        antes: compactPromotionItem(existing),
        depois: afterPromos.map((entry: any) => compactPromotionItem(entry)),
        endpoint: write.path_used
      });
      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        promocoes_depois: afterPromos.map((entry: any) => compactPromotionItem(entry))
      });
    }
  );

  server.registerTool(
    "excluir_campanha_vendedor",
    {
      description:
        "Exclui uma SELLER_CAMPAIGN inteira com protecoes fortes. Nunca permite excluir a campanha Damiao.",
      inputSchema: {
        promotion_id: z.string().min(2),
        confirmar_nome: z.string().min(1),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ promotion_id, confirmar_nome, confirmar, motivo }) => {
      if (promotion_id === "C-MLB5661788") {
        throw new Error("Protecao Stop Kar: a campanha Damiao nao pode ser excluida por esta ferramenta.");
      }
      const campaign = await meliGet(
        env,
        `/seller-promotions/promotions/${encodeURIComponent(promotion_id)}`,
        { promotion_type: "SELLER_CAMPAIGN", app_version: "v2" }
      );
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        campaign: {
          id: campaign?.id ?? promotion_id,
          name: campaign?.name ?? null,
          status: campaign?.status ?? null,
          start_date: campaign?.start_date ?? null,
          finish_date: campaign?.finish_date ?? null,
          type: campaign?.type ?? null
        },
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };
      if (String(campaign?.name ?? "") !== confirmar_nome) {
        return textResult({
          ...preview,
          acao: "bloqueado_nome_nao_confere",
          mensagem: "O nome informado nao corresponde exatamente ao nome atual da campanha."
        });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para excluir a campanha, informe um motivo com pelo menos 5 caracteres.");
      }

      requirePromotionWritesEnabled(env);
      const write = await meliWrite(
        env,
        "DELETE",
        `/seller-promotions/promotions/${encodeURIComponent(promotion_id)}?promotion_type=SELLER_CAMPAIGN&app_version=v2`
      );
      const audit_id = await recordOperationAudit(env, "promotion:campaign-delete:audit", {
        tipo: "seller_campaign_delete",
        promotion_id,
        motivo: motivo.trim(),
        antes: campaign,
        endpoint: write.path_used
      });
      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used
      });
    }
  );

  server.registerTool(
    "criar_campanha_vendedor",
    {
      description:
        "Cria uma campanha propria SELLER_CAMPAIGN de curta duracao. Nao e a oferta oficial LIGHTNING do Mercado Livre.",
      inputSchema: {
        nome: z.string().min(3).max(100),
        data_inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        data_fim: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ nome, data_inicio, data_fim, confirmar, motivo }) => {
      const start = new Date(`${data_inicio}T12:00:00Z`);
      const finish = new Date(`${data_fim}T12:00:00Z`);
      const days = Math.round((finish.getTime() - start.getTime()) / 86_400_000);
      if (!Number.isFinite(days) || days < 0) {
        throw new Error("data_fim deve ser igual ou posterior a data_inicio.");
      }
      if (days > 14) {
        throw new Error("Campanha do vendedor deve respeitar o prazo maximo documentado de 14 dias.");
      }
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        nome,
        promotion_type: "SELLER_CAMPAIGN",
        sub_type: "FLEXIBLE_PERCENTAGE",
        data_inicio,
        data_fim,
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para criar a campanha, informe um motivo com pelo menos 5 caracteres.");
      }
      requirePromotionWritesEnabled(env);
      const write = await meliWrite(
        env,
        "POST",
        "/seller-promotions/promotions?app_version=v2",
        {
          promotion_type: "SELLER_CAMPAIGN",
          name: nome,
          sub_type: "FLEXIBLE_PERCENTAGE",
          start_date: `${data_inicio}T00:00:00`,
          finish_date: `${data_fim}T00:00:00`
        }
      );
      const audit_id = await recordOperationAudit(env, "promotion:campaign-create:audit", {
        tipo: "seller_campaign_create",
        motivo: motivo.trim(),
        solicitado: preview,
        resposta: write.data,
        endpoint: write.path_used
      });
      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        campanha_criada: write.data
      });
    }
  );

  server.registerTool(
    "participar_promocao_1010_damiao",
    {
      description:
        "Inclui em lotes seguros na campanha oficial 10.10 (DEAL P-MLB18061082) os anuncios ativos da campanha Damiao, preservando o preco promocional ja configurado. Faz preview por padrao, valida convite e faixa de preco e exige confirmacao para gravar.",
      inputSchema: {
        limite_lote: z.number().int().min(1).max(25).optional().default(20),
        item_ids: z.array(z.string().regex(/^MLB\d+$/)).min(1).max(5).optional()
          .describe("MLBs especificos para validar e incluir, evitando paginacao de centenas de anuncios."),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ limite_lote, item_ids, confirmar, motivo }) => {
      const sourcePromotionId = "C-MLB5661788";
      const targetPromotionId = "P-MLB18061082";
      const batchLimit = Number(limite_lote ?? 20);

      const fetchPromotionItems = async (
        promotionId: string,
        promotionType: string,
        status: "started" | "candidate"
      ) => {
        const results: any[] = [];
        let searchAfter: string | undefined;

        for (let page = 0; page < 30; page += 1) {
          const data = await meliGet(
            env,
            `/seller-promotions/promotions/${encodeURIComponent(promotionId)}/items`,
            {
              promotion_type: promotionType,
              status,
              status_item: "active",
              app_version: "v2",
              limit: "50",
              search_after: searchAfter
            }
          );
          const entries = Array.isArray(data?.results)
            ? data.results
            : Array.isArray(data)
              ? data
              : [];
          results.push(...entries);
          searchAfter =
            data?.searchAfter ?? data?.search_after ?? data?.paging?.searchAfter ?? undefined;
          if (!searchAfter) return results;
        }

        throw new Error(`Paginacao excedeu o limite seguro para a promocao ${promotionId}.`);
      };

      const me = await meliGet(env, "/users/me");
      const campaignsData = await meliGet(
        env,
        `/seller-promotions/users/${encodeURIComponent(String(me.id))}`,
        { app_version: "v2" }
      );
      const campaigns = Array.isArray(campaignsData?.results)
        ? campaignsData.results
        : Array.isArray(campaignsData)
          ? campaignsData
          : [];
      const sourceCampaign = campaigns.find(
        (entry: any) =>
          String(entry?.id) === sourcePromotionId &&
          String(entry?.type ?? "").toUpperCase() === "SELLER_CAMPAIGN"
      );
      const targetCampaign = campaigns.find(
        (entry: any) =>
          String(entry?.id) === targetPromotionId &&
          String(entry?.type ?? "").toUpperCase() === "DEAL"
      );

      const sourceCampaignName = String(sourceCampaign?.name ?? "").trim().toLocaleLowerCase("pt-BR");
      if (!sourceCampaign || !["damiao", "damião", "sk pecas", "sk peças"].includes(sourceCampaignName)) {
        throw new Error("Protecao Stop Kar: a campanha de origem SK pecas nao foi confirmada.");
      }
      if (!targetCampaign || String(targetCampaign?.name ?? "") !== "10.10") {
        throw new Error("Protecao Stop Kar: a campanha oficial 10.10 nao foi confirmada.");
      }
      if (String(targetCampaign?.status ?? "") !== "started") {
        throw new Error("A campanha oficial 10.10 nao esta ativa.");
      }

      const damiaoStarted: any[] = [];
      const targetCandidates: any[] = [];
      const targetStarted: any[] = [];
      // Clientes que ainda exponham o esquema antigo podem enviar o escopo
      // no motivo no formato LOTE_1010:MLB123,MLB456|justificativa.
      // O mesmo limite e as mesmas validacoes de elegibilidade se aplicam.
      const matchLoteMotivo = String(motivo ?? "").match(
        /^LOTE_1010:\s*(MLB\d+(?:\s*,\s*MLB\d+)*)\s*\|/i
      );
      const selectedItemIds =
        item_ids?.length ? item_ids : matchLoteMotivo?.[1]?.split(/\s*,\s*/);
      if (selectedItemIds && (selectedItemIds.length > 5 ||
        selectedItemIds.some((id: string) => !/^MLB\d+$/.test(id)))) {
        throw new Error("Lote 10.10 invalido: informe de 1 a 5 MLBs.");
      }
      if (selectedItemIds?.length) {
        // Escopo restrito: cada MLB precisa comprovar individualmente
        // promocao SK started e convite DEAL candidate, ou DEAL started.
        for (const itemId of [...new Set(selectedItemIds)]) {
          const promotions = await getItemPromotions(env, itemId);
          const source = promotions.find(
            (row: any) =>
              promotionIdOf(row) === sourcePromotionId &&
              String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN" &&
              String(row?.status ?? "") === "started"
          );
          const target = promotions.find(
            (row: any) =>
              promotionIdOf(row) === targetPromotionId &&
              String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "DEAL"
          );
          if (source) damiaoStarted.push({ ...source, id: itemId });
          if (target?.status === "candidate") targetCandidates.push({ ...target, id: itemId });
          if (target?.status === "started") targetStarted.push({ ...target, id: itemId });
        }
      } else {
        const pages = await Promise.all([
          fetchPromotionItems(sourcePromotionId, "SELLER_CAMPAIGN", "started"),
          fetchPromotionItems(targetPromotionId, "DEAL", "candidate"),
          fetchPromotionItems(targetPromotionId, "DEAL", "started")
        ]);
        damiaoStarted.push(...pages[0]);
        targetCandidates.push(...pages[1]);
        targetStarted.push(...pages[2]);
      }

      const candidateById = new Map(
        targetCandidates.map((entry: any) => [String(entry?.id), entry])
      );
      const startedIds = new Set(targetStarted.map((entry: any) => String(entry?.id)));
      const alreadyStarted = damiaoStarted.filter((entry: any) =>
        startedIds.has(String(entry?.id))
      );
      const blocked: any[] = [];
      const eligible: Array<{
        item_id: string;
        deal_price: number;
        original_price: number | null;
        min_discounted_price: number | null;
        max_discounted_price: number | null;
        suggested_discounted_price: number | null;
      }> = [];

      for (const source of damiaoStarted) {
        const itemId = String(source?.id ?? "");
        if (!itemId || startedIds.has(itemId)) continue;
        const candidate = candidateById.get(itemId);
        if (!candidate) {
          blocked.push({ item_id: itemId, motivo: "sem_convite_1010" });
          continue;
        }

        const price = Number(source?.price);
        const minPrice = Number(candidate?.min_discounted_price);
        const maxPrice = Number(candidate?.max_discounted_price);
        const hasMin = Number.isFinite(minPrice) && minPrice > 0;
        const hasMax = Number.isFinite(maxPrice) && maxPrice > 0;
        const validPrice =
          Number.isFinite(price) &&
          price > 0 &&
          (!hasMin || price >= minPrice) &&
          (!hasMax || price <= maxPrice);

        if (!validPrice) {
          blocked.push({
            item_id: itemId,
            motivo: "preco_damiao_fora_da_faixa_1010",
            deal_price: Number.isFinite(price) ? price : null,
            min_discounted_price: hasMin ? minPrice : null,
            max_discounted_price: hasMax ? maxPrice : null
          });
          continue;
        }

        eligible.push({
          item_id: itemId,
          deal_price: price,
          original_price: Number.isFinite(Number(candidate?.original_price))
            ? Number(candidate.original_price)
            : null,
          min_discounted_price: hasMin ? minPrice : null,
          max_discounted_price: hasMax ? maxPrice : null,
          suggested_discounted_price: Number.isFinite(
            Number(candidate?.suggested_discounted_price)
          )
            ? Number(candidate.suggested_discounted_price)
            : null
        });
      }

      // Somente aderir a DEALs quando a margem estiver validada com
      // custo real Tray, tarifa oficial ML e frete estimado no preco do DEAL.
      // Qualquer custo ausente bloqueia o item sem modificar precos.
      const safeBatch: Array<(typeof eligible)[number] & {
        seller_sku: string;
        custo_produto: number;
        comissao: number;
        frete_estimado: number;
        margem_liquida_percentual: number;
      }> = [];
      let margemVerificada = 0;
      const margemMinimaPercentual = 10;
      const impostoPercentual = 11;
      const adsReservaPercentual = 10;

      for (const entry of eligible) {
        if (safeBatch.length >= batchLimit) break;
        margemVerificada += 1;
        try {
          const item = await meliGet(env, "/items/" + encodeURIComponent(entry.item_id));
          if (
            String(item?.id ?? "") !== entry.item_id ||
            String(item?.seller_id ?? "") !== String(me?.id ?? "") ||
            item?.status !== "active" ||
            !(Number(item?.available_quantity) > 0)
          ) {
            throw new Error("anuncio_nao_ativo_ou_sem_estoque");
          }
          if (Array.isArray(item?.variations) && item.variations.length > 0) {
            throw new Error("variacoes_exigem_conferencia_individual_de_custo");
          }
          const sku = String(getSellerSku(item) ?? "").trim();
          if (!sku) throw new Error("sku_ausente");

          const listingType = String(item?.listing_type_id ?? "");
          const logisticType = String(item?.shipping?.logistic_type ?? "");
          const shippingMode = String(item?.shipping?.mode ?? "");
          const categoryId = String(item?.category_id ?? "");
          const freeShipping = item?.shipping?.free_shipping;
          if (
            !["gold_special", "gold_pro"].includes(listingType) ||
            !logisticType ||
            !shippingMode ||
            !categoryId ||
            typeof freeShipping !== "boolean"
          ) {
            throw new Error("dados_logisticos_ou_tipo_anuncio_incompletos");
          }

          const trayResponse = await trayGet(env, "products", {
            reference: sku,
            limit: "20"
          });
          let produtosExatos = trayProductRows(trayResponse)
            .map((row: any) => trayProductObject(row))
            .filter((product: any) => String(product?.reference ?? "").trim() === sku);
          if (produtosExatos.length !== 1) {
            // Estes MLBs usam o ID interno Tray como SKU. Vinculos conferidos
            // com ficha Mercado Livre, nome, lado/modelo, ID e custo Tray.
            // Nao altera SKU e nao usa ID desconhecido automaticamente.
            const trayIdsVerificados: Record<string, {
              id: string; tipo: string; modelo: string
            }> = {
              MLB6845184786: { id: "183", tipo: "calota", modelo: "ka" },
              MLB5342636261: { id: "125", tipo: "lanterna", modelo: "gol" },
              MLB5337657429: { id: "583", tipo: "lanterna", modelo: "s10" },
              MLB5336580317: { id: "587", tipo: "lanterna", modelo: "s10" },
              MLB5336579099: { id: "585", tipo: "lanterna", modelo: "s10" },
              MLB5336038509: { id: "519", tipo: "lanterna", modelo: "ranger" },
              MLB5336006439: { id: "513", tipo: "lanterna", modelo: "ranger" }
            };
            const autorizado = trayIdsVerificados[entry.item_id];
            const conferir = (valor: unknown, termo: string) => {
              const v = String(valor ?? "").normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "").toLowerCase();
              return new RegExp("(^|[^a-z0-9])" + termo + "([^a-z0-9]|$)").test(v);
            };
            if (
              autorizado &&
              sku === autorizado.id &&
              String(item?.seller_custom_field ?? "").trim() === autorizado.id &&
              conferir(item?.title, autorizado.tipo) &&
              conferir(item?.title, autorizado.modelo)
            ) {
              const respostaPorId = await trayGet(env, "products", {
                id: autorizado.id,
                limit: "2"
              });
              produtosExatos = trayProductRows(respostaPorId)
                .map((row: any) => trayProductObject(row))
                .filter((product: any) =>
                  String(product?.id ?? "") === autorizado.id &&
                  String(product?.reference ?? "").trim().length > 0 &&
                  Number(product?.cost_price) > 0 &&
                  conferir(product?.name, autorizado.tipo) &&
                  conferir(product?.name, autorizado.modelo)
                );
            }
          }
          if (produtosExatos.length !== 1) {
            throw new Error("referencia_Tray_ausente_ou_duplicada");
          }
          const custoProduto = Number(produtosExatos[0]?.cost_price);
          if (!Number.isFinite(custoProduto) || custoProduto <= 0) {
            throw new Error("custo_Tray_invalido");
          }

          const [freteData, taxaData] = await Promise.all([
            meliGet(
              env,
              "/users/" + encodeURIComponent(String(me.id)) + "/shipping_options/free",
              {
                item_id: entry.item_id,
                item_price: String(entry.deal_price),
                listing_type_id: listingType,
                mode: shippingMode,
                condition: String(item?.condition ?? "new"),
                logistic_type: logisticType,
                free_shipping: String(freeShipping),
                verbose: "true"
              }
            ),
            meliGet(env, "/sites/MLB/listing_prices", {
              price: String(entry.deal_price),
              category_id: categoryId,
              listing_type_id: listingType,
              currency_id: String(item?.currency_id ?? "BRL"),
              logistic_type: logisticType,
              shipping_mode: shippingMode,
              channel: "marketplace"
            })
          ]);
          const valorFrete = freteData?.coverage?.all_country?.list_cost;
          const taxas = Array.isArray(taxaData) ? taxaData : [taxaData];
          const taxaEscolhida = taxas.find(
            (row: any) => String(row?.listing_type_id ?? "") === listingType
          );
          const valorComissao = taxaEscolhida?.sale_fee_amount;
          if (valorFrete == null || valorComissao == null) {
            throw new Error("frete_ou_comissao_nao_confirmados");
          }
          const freteEstimado = Number(valorFrete);
          const comissao = Number(valorComissao);
          if (
            !Number.isFinite(freteEstimado) ||
            freteEstimado < 0 ||
            !Number.isFinite(comissao) ||
            comissao < 0
          ) {
            throw new Error("frete_ou_comissao_nao_confirmados");
          }

          const preco = entry.deal_price;
          const lucro =
            preco -
            custoProduto -
            freteEstimado -
            comissao -
            preco * ((impostoPercentual + adsReservaPercentual) / 100);
          const margem = (lucro / preco) * 100;
          if (!Number.isFinite(margem) || margem + 0.000001 < margemMinimaPercentual) {
            blocked.push({
              item_id: entry.item_id,
              motivo: "margem_inferior_a_10_percent",
              margem_liquida_percentual: Number.isFinite(margem)
                ? Number(margem.toFixed(2))
                : null,
              deal_price: preco
            });
            continue;
          }

          safeBatch.push({
            ...entry,
            seller_sku: sku,
            custo_produto: custoProduto,
            comissao,
            frete_estimado: freteEstimado,
            margem_liquida_percentual: Number(margem.toFixed(2))
          });
        } catch (error) {
          blocked.push({
            item_id: entry.item_id,
            motivo: "validacao_de_margem_indisponivel",
            detalhe: error instanceof Error ? error.message : String(error)
          });
        }
      }
      const batch = safeBatch;
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        origem: {
          id: sourcePromotionId,
          nome: sourceCampaign?.name ?? "Damiao",
          tipo: "SELLER_CAMPAIGN",
          itens_ativos: damiaoStarted.length
        },
        destino: {
          id: targetPromotionId,
          nome: targetCampaign?.name ?? "10.10",
          tipo: "DEAL",
          status: targetCampaign?.status ?? null
        },
        ja_ativos_na_1010: alreadyStarted.length,
        elegiveis_por_convite_e_preco: eligible.length,
        margem_verificada: margemVerificada,
        margem_minima_percentual: margemMinimaPercentual,
        imposto_percentual: impostoPercentual,
        ads_reserva_percentual: adsReservaPercentual,
        elegiveis_restantes: safeBatch.length,
        pendentes_de_validacao_de_margem: Math.max(0, eligible.length - margemVerificada),
        bloqueados: blocked.length,
        limite_lote: batchLimit,
        lote_preparado: batch.length,
        proximos_itens: batch,
        bloqueios: blocked.slice(0, 25),
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };

      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para incluir os anuncios na 10.10, informe um motivo com pelo menos 5 caracteres.");
      }
      requirePromotionWritesEnabled(env);

      const results: Array<{
        item_id: string;
        deal_price: number;
        status: "enviado" | "falhou";
        endpoint?: string;
        resposta?: unknown;
        erro?: string;
      }> = [];

      for (const entry of batch) {
        try {
          const write = await meliWrite(
            env,
            "POST",
            `/seller-promotions/items/${encodeURIComponent(entry.item_id)}?app_version=v2`,
            {
              deal_price: entry.deal_price,
              promotion_id: targetPromotionId,
              promotion_type: "DEAL"
            }
          );
          results.push({
            item_id: entry.item_id,
            deal_price: entry.deal_price,
            status: "enviado",
            endpoint: write.path_used,
            resposta: write.data
          });
        } catch (error) {
          results.push({
            item_id: entry.item_id,
            deal_price: entry.deal_price,
            status: "falhou",
            erro: error instanceof Error ? error.message : String(error)
          });
        }
      }

      // Consulta o status de cada item individualmente, para evitar dezenas
      // de chamadas paginadas que podem estourar o limite do Cloudflare Worker.
      const confirmedResults = [];
      for (const entry of results) {
        let campanha: any = null;
        let verificacaoErro: string | null = null;
        try {
          const promocoes = await getItemPromotions(env, entry.item_id);
          campanha = promocoes.find(
            (promotion: any) =>
              promotionIdOf(promotion) === targetPromotionId &&
              String(promotion?.type ?? promotion?.promotion_type ?? "").toUpperCase() === "DEAL"
          );
        } catch (error) {
          verificacaoErro = error instanceof Error ? error.message : String(error);
        }
        const precoAtual = campanha?.price == null ? null : Number(campanha.price);
        const precoConfere =
          precoAtual !== null &&
          Number.isFinite(precoAtual) &&
          Math.abs(precoAtual - entry.deal_price) < 0.011;
        confirmedResults.push({
          ...entry,
          preco_1010_confirmado: precoAtual,
          preco_confere: precoConfere,
          status_1010: campanha?.status ?? null,
          verificacao_erro: verificacaoErro,
          confirmado_na_1010: campanha?.status === "started" && precoConfere
        });
      }
      const confirmedCount = confirmedResults.filter(
        (entry) => entry.confirmado_na_1010
      ).length;
      const audit_id = await recordOperationAudit(env, "promotion:deal-1010:audit", {
        tipo: "deal_1010_join_batch",
        origem: sourcePromotionId,
        destino: targetPromotionId,
        motivo: motivo.trim(),
        lote_solicitado: batch.length,
        confirmados: confirmedCount,
        resultados: confirmedResults
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        enviados: results.filter((entry) => entry.status === "enviado").length,
        falhas: results.filter((entry) => entry.status === "falhou").length,
        confirmados_na_1010: confirmedCount,
        restantes_estimados: Math.max(0, eligible.length - confirmedCount),
        resultados: confirmedResults
      });
    }
  );


  server.registerTool(
      "participar_promocao_1111_damiao",
      {
        description:
          "Inclui em lotes seguros na campanha oficial 11.11 (DEAL P-MLB17909028) os anuncios ativos da campanha Damiao, preservando o preco promocional ja configurado. Faz preview por padrao, valida convite e faixa de preco e exige confirmacao para gravar.",
        inputSchema: {
          limite_lote: z.number().int().min(1).max(25).optional().default(20),
          item_ids: z.array(z.string().regex(/^MLB\d+$/)).min(1).max(5).optional()
            .describe("MLBs especificos para validar e incluir, evitando paginacao de centenas de anuncios."),
          deal_price: z.number().positive().optional()
            .describe("Preco do DEAL para um unico item_id. Permite entrar no 11.11 sem depender de uma SELLER_CAMPAIGN iniciada."),
          deal_prices: z.record(z.string().regex(/^MLB\d+$/), z.number().positive()).optional()
            .describe("Precos promocionais por MLB (ate 5 anuncios por lote). Usar apos aprovacao individual dos precos."),
          component_skus: z.array(z.string().min(1)).min(1).max(20).optional()
            .describe("SKUs Tray que compoem um kit. O custo e somado automaticamente para validar a margem."),
          margem_minima_percentual: z.number().min(0).max(80).optional().default(10),
          ads_reserva_percentual: z.number().min(0).max(10).optional().default(10)
            .describe("Reserva Ads no calculo de margem. Informe 0 para precificar sem Ads, ou 10 para reserva conservadora."),
          confirmar: z.boolean().optional().default(false),
          motivo: z.string().max(300).optional()
        }
      },
      async ({ limite_lote, item_ids, deal_price, deal_prices, component_skus, margem_minima_percentual, ads_reserva_percentual, confirmar, motivo }) => {
        const sourcePromotionId = "C-MLB5661788";
        const targetPromotionId = "P-MLB17909028";
        const batchLimit = Number(limite_lote ?? 20);
  
        const fetchPromotionItems = async (
          promotionId: string,
          promotionType: string,
          status: "started" | "candidate"
        ) => {
          const results: any[] = [];
          let searchAfter: string | undefined;
  
          for (let page = 0; page < 30; page += 1) {
            const data = await meliGet(
              env,
              `/seller-promotions/promotions/${encodeURIComponent(promotionId)}/items`,
              {
                promotion_type: promotionType,
                status,
                status_item: "active",
                app_version: "v2",
                limit: "50",
                search_after: searchAfter
              }
            );
            const entries = Array.isArray(data?.results)
              ? data.results
              : Array.isArray(data)
                ? data
                : [];
            results.push(...entries);
            searchAfter =
              data?.searchAfter ?? data?.search_after ?? data?.paging?.searchAfter ?? undefined;
            if (!searchAfter) return results;
          }
  
          throw new Error(`Paginacao excedeu o limite seguro para a promocao ${promotionId}.`);
        };
  
        const me = await meliGet(env, "/users/me");
        const campaignsData = await meliGet(
          env,
          `/seller-promotions/users/${encodeURIComponent(String(me.id))}`,
          { app_version: "v2" }
        );
        const campaigns = Array.isArray(campaignsData?.results)
          ? campaignsData.results
          : Array.isArray(campaignsData)
            ? campaignsData
            : [];
        const sourceCampaign = campaigns.find(
          (entry: any) =>
            String(entry?.id) === sourcePromotionId &&
            String(entry?.type ?? "").toUpperCase() === "SELLER_CAMPAIGN"
        );
        const targetCampaign = campaigns.find(
          (entry: any) =>
            String(entry?.id) === targetPromotionId &&
            String(entry?.type ?? "").toUpperCase() === "DEAL"
        );
  
        const sourceCampaignName = String(sourceCampaign?.name ?? "").trim().toLocaleLowerCase("pt-BR");
        if (!item_ids?.length && (!sourceCampaign || !["damiao", "damião", "sk pecas", "sk peças"].includes(sourceCampaignName))) {
          throw new Error("Protecao Stop Kar: a campanha de origem SK pecas nao foi confirmada.");
        }
        if (!targetCampaign || String(targetCampaign?.name ?? "") !== "11.11 da Black") {
          throw new Error("Protecao Stop Kar: a campanha oficial 11.11 nao foi confirmada.");
        }
        const targetCampaignStatus = String(targetCampaign?.status ?? "");
        if (!["pending", "started"].includes(targetCampaignStatus)) {
          throw new Error("A campanha oficial 11.11 nao esta disponivel para adesao.");
        }
  
        const damiaoStarted: any[] = [];
        const semPrecoExplicito: string[] = [];
        const targetCandidates: any[] = [];
        const targetStarted: any[] = [];
        // Clientes que ainda exponham o esquema antigo podem enviar o escopo
        // no motivo no formato LOTE_1111:MLB123,MLB456|justificativa.
        // O mesmo limite e as mesmas validacoes de elegibilidade se aplicam.
        const matchLoteMotivo = String(motivo ?? "").match(
          /^LOTE_1111:\s*(MLB\d+(?:\s*,\s*MLB\d+)*)\s*\|/i
        );
        const selectedItemIds =
          item_ids?.length ? item_ids : matchLoteMotivo?.[1]?.split(/\s*,\s*/);
        if (selectedItemIds && (selectedItemIds.length > 5 ||
          selectedItemIds.some((id: string) => !/^MLB\d+$/.test(id)))) {
          throw new Error("Lote 11.11 invalido: informe de 1 a 5 MLBs.");
        }
        if (deal_price !== undefined && selectedItemIds?.length !== 1) {
          throw new Error("deal_price explicito exige exatamente um item_id.");
        }
        const idsComPrecoExplicito = Object.keys(deal_prices ?? {});
        if (idsComPrecoExplicito.length && (!selectedItemIds?.length ||
          idsComPrecoExplicito.some((id) => !selectedItemIds.includes(id)))) {
          throw new Error("deal_prices deve conter apenas MLBs presentes no lote selecionado.");
        }
        if (component_skus?.length && selectedItemIds?.length !== 1) {
          throw new Error("component_skus exige exatamente um item_id.");
        }
        if (selectedItemIds?.length) {
          // Escopo restrito: cada MLB precisa comprovar individualmente
          // promocao SK started e convite DEAL candidate, ou DEAL started.
          for (const itemId of [...new Set(selectedItemIds)]) {
            const promotions = await getItemPromotions(env, itemId);
            const source = promotions.find(
              (row: any) =>
                promotionIdOf(row) === sourcePromotionId &&
                String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN" &&
                String(row?.status ?? "") === "started"
            );
            const target = promotions.find(
              (row: any) =>
                promotionIdOf(row) === targetPromotionId &&
                String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "DEAL"
            );
            const precoExplicitado = deal_prices?.[itemId] ??
              (selectedItemIds?.length === 1 ? deal_price : undefined);
            const statusOferta = String(target?.status ?? "");
            const precoInformado = precoExplicitado !== undefined;
            const ofertaDisponivel = ["candidate", "started", "pending"].includes(statusOferta);
            // MLB explicitamente selecionado pode atualizar DEAL ja ativo/programado.
            if (ofertaDisponivel && precoInformado) {
              damiaoStarted.push({
                id: itemId,
                price: Number(precoExplicitado),
                status: "explicit_price",
                origem_preco: "deal_prices_ou_deal_price"
              });
            } else if (source && statusOferta === "candidate") {
              damiaoStarted.push({ ...source, id: itemId });
            } else if (statusOferta === "candidate") {
              semPrecoExplicito.push(itemId);
            }
            if (statusOferta === "candidate" || (ofertaDisponivel && precoInformado)) {
              targetCandidates.push({ ...target, id: itemId });
            }
            if (statusOferta === "started") targetStarted.push({ ...target, id: itemId });
          }
        } else {
          const pages = await Promise.all([
            fetchPromotionItems(sourcePromotionId, "SELLER_CAMPAIGN", "started"),
            fetchPromotionItems(targetPromotionId, "DEAL", "candidate"),
            fetchPromotionItems(targetPromotionId, "DEAL", "started")
          ]);
          damiaoStarted.push(...pages[0]);
          targetCandidates.push(...pages[1]);
          targetStarted.push(...pages[2]);
        }
  
        const candidateById = new Map(
          targetCandidates.map((entry: any) => [String(entry?.id), entry])
        );
        const startedIds = new Set(targetStarted.map((entry: any) => String(entry?.id)));
        const alreadyStarted = damiaoStarted.filter((entry: any) =>
          startedIds.has(String(entry?.id))
        );
        const blocked: any[] = semPrecoExplicito.map((item_id) => ({ item_id, motivo: "preco_explicito_necessario_sem_campanha_origem" }));
        const eligible: Array<{
          item_id: string;
          deal_price: number;
          original_price: number | null;
          min_discounted_price: number | null;
          max_discounted_price: number | null;
          suggested_discounted_price: number | null;
          atualizar_oferta_existente: boolean;
          preco_anterior_oferta: number | null;
        }> = [];
  
        for (const source of damiaoStarted) {
          const itemId = String(source?.id ?? "");
          if (!itemId || (startedIds.has(itemId) && source?.status !== "explicit_price")) continue;
          const candidate = candidateById.get(itemId);
          if (!candidate) {
            blocked.push({ item_id: itemId, motivo: "sem_convite_1111" });
            continue;
          }
  
          const price = Number(source?.price);
          const statusAtualOferta = String(candidate?.status ?? "");
          const atualizarOfertaExistente = ["started", "pending"].includes(statusAtualOferta);
          const precoAtualOferta = Number(candidate?.price);
          if (atualizarOfertaExistente && (
            source?.status !== "explicit_price" ||
            !Number.isFinite(precoAtualOferta) ||
            precoAtualOferta <= 0 ||
            !Number.isFinite(price) ||
            price >= precoAtualOferta - 0.000001
          )) {
            blocked.push({
              item_id: itemId,
              motivo: "atualizacao_deal_exige_preco_explicito_menor_que_atual",
              preco_atual: Number.isFinite(precoAtualOferta) ? precoAtualOferta : null,
              preco_solicitado: Number.isFinite(price) ? price : null
            });
            continue;
          }
          const minPrice = Number(candidate?.min_discounted_price);
          const maxPrice = Number(candidate?.max_discounted_price);
          const hasMin = Number.isFinite(minPrice) && minPrice > 0;
          const hasMax = Number.isFinite(maxPrice) && maxPrice > 0;
          const validPrice =
            Number.isFinite(price) &&
            price > 0 &&
            (!hasMin || price >= minPrice) &&
            (!hasMax || price <= maxPrice);
  
          if (!validPrice) {
            blocked.push({
              item_id: itemId,
              motivo: "preco_damiao_fora_da_faixa_1111",
              deal_price: Number.isFinite(price) ? price : null,
              min_discounted_price: hasMin ? minPrice : null,
              max_discounted_price: hasMax ? maxPrice : null
            });
            continue;
          }
  
          eligible.push({
            item_id: itemId,
            deal_price: price,
            atualizar_oferta_existente: atualizarOfertaExistente,
            preco_anterior_oferta: atualizarOfertaExistente ? precoAtualOferta : null,
            original_price: Number.isFinite(Number(candidate?.original_price))
              ? Number(candidate.original_price)
              : null,
            min_discounted_price: hasMin ? minPrice : null,
            max_discounted_price: hasMax ? maxPrice : null,
            suggested_discounted_price: Number.isFinite(
              Number(candidate?.suggested_discounted_price)
            )
              ? Number(candidate.suggested_discounted_price)
              : null
          });
        }
  
        // Somente aderir a DEALs quando a margem estiver validada com
        // custo real Tray, tarifa oficial ML e frete estimado no preco do DEAL.
        // Qualquer custo ausente bloqueia o item sem modificar precos.
        const safeBatch: Array<(typeof eligible)[number] & {
          seller_sku: string;
          custo_produto: number;
          comissao: number;
          frete_estimado: number;
          margem_liquida_percentual: number;
          ads_ativo: boolean;
          ads_status_confirmado: boolean;
          ads_reserva_percentual: number;
          custo_fonte: string;
        }> = [];
        let margemVerificada = 0;
        const margemMinimaPercentual = Number(margem_minima_percentual ?? 10);
        const impostoPercentual = 11;
        const adsReservaPercentualPadrao = Number(ads_reserva_percentual ?? 10);
  
        for (const entry of eligible) {
          if (safeBatch.length >= batchLimit) break;
          margemVerificada += 1;
          try {
            const item = await meliGet(env, "/items/" + encodeURIComponent(entry.item_id));
            if (
              String(item?.id ?? "") !== entry.item_id ||
              String(item?.seller_id ?? "") !== String(me?.id ?? "") ||
              item?.status !== "active" ||
              !(Number(item?.available_quantity) > 0)
            ) {
              throw new Error("anuncio_nao_ativo_ou_sem_estoque");
            }
            if (Array.isArray(item?.variations) && item.variations.length > 0) {
              throw new Error("variacoes_exigem_conferencia_individual_de_custo");
            }
            const sku = String(getSellerSku(item) ?? "").trim();
            if (!sku) throw new Error("sku_ausente");
  
            const listingType = String(item?.listing_type_id ?? "");
            const logisticType = String(item?.shipping?.logistic_type ?? "");
            const shippingMode = String(item?.shipping?.mode ?? "");
            const categoryId = String(item?.category_id ?? "");
            const freeShipping = item?.shipping?.free_shipping;
            if (
              !["gold_special", "gold_pro"].includes(listingType) ||
              !logisticType ||
              !shippingMode ||
              !categoryId ||
              typeof freeShipping !== "boolean"
            ) {
              throw new Error("dados_logisticos_ou_tipo_anuncio_incompletos");
            }
  
            let custoProduto: number;
            let custoFonte = "tray_sku";
            const usarComponentes =
              selectedItemIds?.length === 1 &&
              selectedItemIds[0] === entry.item_id &&
              Array.isArray(component_skus) &&
              component_skus.length > 0;

            if (usarComponentes) {
              let somaComponentes = 0;
              for (const componentSku of component_skus) {
                const respostaComponente = await trayGet(env, "products", {
                  reference: String(componentSku).trim(),
                  limit: "20"
                });
                const componentesExatos = trayProductRows(respostaComponente)
                  .map((row: any) => trayProductObject(row))
                  .filter((product: any) =>
                    String(product?.reference ?? "").trim() === String(componentSku).trim()
                  );
                if (componentesExatos.length !== 1) {
                  throw new Error("componente_Tray_ausente_ou_duplicado:" + componentSku);
                }
                const custoComponente = Number(componentesExatos[0]?.cost_price);
                if (!Number.isFinite(custoComponente) || custoComponente <= 0) {
                  throw new Error("custo_componente_Tray_invalido:" + componentSku);
                }
                somaComponentes += custoComponente;
              }
              custoProduto = somaComponentes;
              custoFonte = "tray_component_skus";
            } else {
              const trayResponse = await trayGet(env, "products", {
                reference: sku,
                limit: "20"
              });
              let produtosExatos = trayProductRows(trayResponse)
                .map((row: any) => trayProductObject(row))
                .filter((product: any) => String(product?.reference ?? "").trim() === sku);
              if (produtosExatos.length !== 1) {
                const trayIdsVerificados: Record<string, {
                  id: string; tipo: string; modelo: string
                }> = {
                  MLB6845184786: { id: "183", tipo: "calota", modelo: "ka" },
                  MLB5342636261: { id: "125", tipo: "lanterna", modelo: "gol" },
                  MLB5337657429: { id: "583", tipo: "lanterna", modelo: "s10" },
                  MLB5336580317: { id: "587", tipo: "lanterna", modelo: "s10" },
                  MLB5336579099: { id: "585", tipo: "lanterna", modelo: "s10" },
                  MLB5336038509: { id: "519", tipo: "lanterna", modelo: "ranger" },
                  MLB5336006439: { id: "513", tipo: "lanterna", modelo: "ranger" }
                };
                const autorizado = trayIdsVerificados[entry.item_id];
                const conferir = (valor: unknown, termo: string) => {
                  const v = String(valor ?? "").normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "").toLowerCase();
                  return new RegExp("(^|[^a-z0-9])" + termo + "([^a-z0-9]|$)").test(v);
                };
                if (
                  autorizado &&
                  sku === autorizado.id &&
                  String(item?.seller_custom_field ?? "").trim() === autorizado.id &&
                  conferir(item?.title, autorizado.tipo) &&
                  conferir(item?.title, autorizado.modelo)
                ) {
                  const respostaPorId = await trayGet(env, "products", {
                    id: autorizado.id,
                    limit: "2"
                  });
                  produtosExatos = trayProductRows(respostaPorId)
                    .map((row: any) => trayProductObject(row))
                    .filter((product: any) =>
                      String(product?.id ?? "") === autorizado.id &&
                      String(product?.reference ?? "").trim().length > 0 &&
                      Number(product?.cost_price) > 0 &&
                      conferir(product?.name, autorizado.tipo) &&
                      conferir(product?.name, autorizado.modelo)
                    );
                }
              }
              if (produtosExatos.length !== 1) {
                throw new Error("referencia_Tray_ausente_ou_duplicada");
              }
              custoProduto = Number(produtosExatos[0]?.cost_price);
              if (!Number.isFinite(custoProduto) || custoProduto <= 0) {
                throw new Error("custo_Tray_invalido");
              }
            }
  
            const [freteData, taxaData] = await Promise.all([
              meliGet(
                env,
                "/users/" + encodeURIComponent(String(me.id)) + "/shipping_options/free",
                {
                  item_id: entry.item_id,
                  item_price: String(entry.deal_price),
                  listing_type_id: listingType,
                  mode: shippingMode,
                  condition: String(item?.condition ?? "new"),
                  logistic_type: logisticType,
                  free_shipping: String(freeShipping),
                  verbose: "true"
                }
              ),
              meliGet(env, "/sites/MLB/listing_prices", {
                price: String(entry.deal_price),
                category_id: categoryId,
                listing_type_id: listingType,
                currency_id: String(item?.currency_id ?? "BRL"),
                logistic_type: logisticType,
                shipping_mode: shippingMode,
                channel: "marketplace"
              })
            ]);
            const valorFrete = freteData?.coverage?.all_country?.list_cost;
            const taxas = Array.isArray(taxaData) ? taxaData : [taxaData];
            const taxaEscolhida = taxas.find(
              (row: any) => String(row?.listing_type_id ?? "") === listingType
            );
            const valorComissao = taxaEscolhida?.sale_fee_amount;
            if (valorFrete == null || valorComissao == null) {
              throw new Error("frete_ou_comissao_nao_confirmados");
            }
            const freteEstimado = Number(valorFrete);
            const comissao = Number(valorComissao);
            if (
              !Number.isFinite(freteEstimado) ||
              freteEstimado < 0 ||
              !Number.isFinite(comissao) ||
              comissao < 0
            ) {
              throw new Error("frete_ou_comissao_nao_confirmados");
            }
  
            let adsAtivo = false;
            let adsStatusConfirmado = false;
            try {
              const advertiser = await getProductAdsAdvertiser(env);
              const adGroups = await getProductAdsAdGroupsForItem(
                env,
                advertiser,
                entry.item_id
              );
              adsAtivo = adGroups.some(
                (group: any) => String(group?.status ?? "").toUpperCase() === "ACTIVE"
              );
              adsStatusConfirmado = true;
            } catch {}
  
            // Precificacao conservadora: reserva 10% para Ads mesmo se o anuncio estiver pausado.
            const adsReservaPercentualItem = adsReservaPercentualPadrao;
  
            const preco = entry.deal_price;
            const lucro =
              preco -
              custoProduto -
              freteEstimado -
              comissao -
              preco * ((impostoPercentual + adsReservaPercentualItem) / 100);
            const margem = (lucro / preco) * 100;
            if (!Number.isFinite(margem) || margem + 0.000001 < margemMinimaPercentual) {
              blocked.push({
                item_id: entry.item_id,
                motivo: "margem_inferior_a_10_percent",
                margem_liquida_percentual: Number.isFinite(margem)
                  ? Number(margem.toFixed(2))
                  : null,
                deal_price: preco
              });
              continue;
            }
  
            safeBatch.push({
              ...entry,
              seller_sku: sku,
              custo_produto: custoProduto,
              comissao,
              frete_estimado: freteEstimado,
              margem_liquida_percentual: Number(margem.toFixed(2)),
              ads_ativo: adsAtivo,
              ads_status_confirmado: adsStatusConfirmado,
              ads_reserva_percentual: adsReservaPercentualItem,
              custo_fonte: custoFonte
            });
          } catch (error) {
            blocked.push({
              item_id: entry.item_id,
              motivo: "validacao_de_margem_indisponivel",
              detalhe: error instanceof Error ? error.message : String(error)
            });
          }
        }
        const batch = safeBatch;
        const preview = {
          acao: confirmar ? "gravar" : "simulacao",
          origem: {
            id: sourcePromotionId,
            nome: sourceCampaign?.name ?? "Damiao",
            tipo: "SELLER_CAMPAIGN",
            itens_ativos: damiaoStarted.length
          },
          destino: {
            id: targetPromotionId,
            nome: targetCampaign?.name ?? "11.11",
            tipo: "DEAL",
            status: targetCampaign?.status ?? null
          },
          ja_ativos_na_1111: alreadyStarted.length,
          elegiveis_por_convite_e_preco: eligible.length,
          margem_verificada: margemVerificada,
          margem_minima_percentual: margemMinimaPercentual,
          imposto_percentual: impostoPercentual,
          ads_reserva_percentual_padrao: adsReservaPercentualPadrao,
          preco_explicito_1111: deal_price ?? null,
          deal_prices: deal_prices ?? {},
          component_skus: component_skus ?? [],
          elegiveis_restantes: safeBatch.length,
          pendentes_de_validacao_de_margem: Math.max(0, eligible.length - margemVerificada),
          bloqueados: blocked.length,
          limite_lote: batchLimit,
          lote_preparado: batch.length,
          atualizacoes_de_preco_preparadas: batch.filter((entry) => entry.atualizar_oferta_existente).length,
          proximos_itens: batch,
          bloqueios: blocked.slice(0, 25),
          escrita_promocoes_habilitada: promotionWritesEnabled(env)
        };
  
        if (!confirmar) return textResult(preview);
        if (!motivo || motivo.trim().length < 5) {
          throw new Error("Para incluir os anuncios na 11.11, informe um motivo com pelo menos 5 caracteres.");
        }
        requirePromotionWritesEnabled(env);
  
        const results: Array<{
          item_id: string;
          deal_price: number;
          status: "enviado" | "falhou";
          endpoint?: string;
          resposta?: unknown;
          erro?: string;
        }> = [];
  
        for (const entry of batch) {
          try {
            const write = await meliWrite(
              env,
              entry.atualizar_oferta_existente ? "PUT" : "POST",
              `/seller-promotions/items/${encodeURIComponent(entry.item_id)}?app_version=v2`,
              {
                deal_price: entry.deal_price,
                promotion_id: targetPromotionId,
                promotion_type: "DEAL"
              }
            );
            results.push({
              item_id: entry.item_id,
              deal_price: entry.deal_price,
              status: "enviado",
              endpoint: write.path_used,
              resposta: write.data
            });
          } catch (error) {
            results.push({
              item_id: entry.item_id,
              deal_price: entry.deal_price,
              status: "falhou",
              erro: error instanceof Error ? error.message : String(error)
            });
          }
        }
  
        // Consulta o status de cada item individualmente, para evitar dezenas
        // de chamadas paginadas que podem estourar o limite do Cloudflare Worker.
        const confirmedResults = [];
        for (const entry of results) {
          let campanha: any = null;
          let verificacaoErro: string | null = null;
          try {
            const promocoes = await getItemPromotions(env, entry.item_id);
            campanha = promocoes.find(
              (promotion: any) =>
                promotionIdOf(promotion) === targetPromotionId &&
                String(promotion?.type ?? promotion?.promotion_type ?? "").toUpperCase() === "DEAL"
            );
          } catch (error) {
            verificacaoErro = error instanceof Error ? error.message : String(error);
          }
          const precoAtual = campanha?.price == null ? null : Number(campanha.price);
          const precoConfere =
            precoAtual !== null &&
            Number.isFinite(precoAtual) &&
            Math.abs(precoAtual - entry.deal_price) < 0.011;
          confirmedResults.push({
            ...entry,
            preco_1111_confirmado: precoAtual,
            preco_confere: precoConfere,
            status_1111: campanha?.status ?? null,
            verificacao_erro: verificacaoErro,
            confirmado_na_1111:
              ["pending", "started"].includes(String(campanha?.status ?? "")) &&
              precoConfere
          });
        }
        const confirmedCount = confirmedResults.filter(
          (entry) => entry.confirmado_na_1111
        ).length;
        const audit_id = await recordOperationAudit(env, "promotion:deal-1111:audit", {
          tipo: "deal_1111_join_batch",
          origem: sourcePromotionId,
          destino: targetPromotionId,
          motivo: motivo.trim(),
          lote_solicitado: batch.length,
          confirmados: confirmedCount,
          resultados: confirmedResults
        });
  
        return textResult({
          ...preview,
          acao: "gravado",
          audit_id,
          enviados: results.filter((entry) => entry.status === "enviado").length,
          falhas: results.filter((entry) => entry.status === "falhou").length,
          confirmados_na_1111: confirmedCount,
          restantes_estimados: Math.max(0, eligible.length - confirmedCount),
          resultados: confirmedResults
        });
      }
    );
  

  server.registerTool(
      "participar_black_friday_2026",
      {
        description:
          "Inclui em lotes seguros na campanha oficial Black Friday 2026 (DEAL P-MLB17911004) os anuncios ativos da campanha Damiao, preservando o preco promocional ja configurado. Faz preview por padrao, valida convite e faixa de preco e exige confirmacao para gravar.",
        inputSchema: {
          limite_lote: z.number().int().min(1).max(25).optional().default(20),
          item_ids: z.array(z.string().regex(/^MLB\d+$/)).min(1).max(5).optional()
            .describe("MLBs especificos para validar e incluir, evitando paginacao de centenas de anuncios."),
          deal_price: z.number().positive().optional()
            .describe("Preco do DEAL para um unico item_id. Permite entrar no Black Friday 2026 sem depender de uma SELLER_CAMPAIGN iniciada."),
          deal_prices: z.record(z.string().regex(/^MLB\d+$/), z.number().positive()).optional()
            .describe("Precos promocionais por MLB (ate 5 anuncios por lote). Usar apos aprovacao individual dos precos."),
          component_skus: z.array(z.string().min(1)).min(1).max(20).optional()
            .describe("SKUs Tray que compoem um kit. O custo e somado automaticamente para validar a margem."),
          margem_minima_percentual: z.number().min(0).max(80).optional().default(10),
          ads_reserva_percentual: z.number().min(0).max(10).optional().default(10)
            .describe("Reserva Ads no calculo de margem. Informe 0 para precificar sem Ads, ou 10 para reserva conservadora."),
          confirmar: z.boolean().optional().default(false),
          motivo: z.string().max(300).optional()
        }
      },
      async ({ limite_lote, item_ids, deal_price, deal_prices, component_skus, margem_minima_percentual, ads_reserva_percentual, confirmar, motivo }) => {
        const sourcePromotionId = "C-MLB5661788";
        const targetPromotionId = "P-MLB17911004";
        const batchLimit = Number(limite_lote ?? 20);
  
        const fetchPromotionItems = async (
          promotionId: string,
          promotionType: string,
          status: "started" | "candidate"
        ) => {
          const results: any[] = [];
          let searchAfter: string | undefined;
  
          for (let page = 0; page < 30; page += 1) {
            const data = await meliGet(
              env,
              `/seller-promotions/promotions/${encodeURIComponent(promotionId)}/items`,
              {
                promotion_type: promotionType,
                status,
                status_item: "active",
                app_version: "v2",
                limit: "50",
                search_after: searchAfter
              }
            );
            const entries = Array.isArray(data?.results)
              ? data.results
              : Array.isArray(data)
                ? data
                : [];
            results.push(...entries);
            searchAfter =
              data?.searchAfter ?? data?.search_after ?? data?.paging?.searchAfter ?? undefined;
            if (!searchAfter) return results;
          }
  
          throw new Error(`Paginacao excedeu o limite seguro para a promocao ${promotionId}.`);
        };
  
        const me = await meliGet(env, "/users/me");
        const campaignsData = await meliGet(
          env,
          `/seller-promotions/users/${encodeURIComponent(String(me.id))}`,
          { app_version: "v2" }
        );
        const campaigns = Array.isArray(campaignsData?.results)
          ? campaignsData.results
          : Array.isArray(campaignsData)
            ? campaignsData
            : [];
        const sourceCampaign = campaigns.find(
          (entry: any) =>
            String(entry?.id) === sourcePromotionId &&
            String(entry?.type ?? "").toUpperCase() === "SELLER_CAMPAIGN"
        );
        const targetCampaign = campaigns.find(
          (entry: any) =>
            String(entry?.id) === targetPromotionId &&
            String(entry?.type ?? "").toUpperCase() === "DEAL"
        );
  
        const sourceCampaignName = String(sourceCampaign?.name ?? "").trim().toLocaleLowerCase("pt-BR");
        if (!item_ids?.length && (!sourceCampaign || !["damiao", "damião", "sk pecas", "sk peças"].includes(sourceCampaignName))) {
          throw new Error("Protecao Stop Kar: a campanha de origem SK pecas nao foi confirmada.");
        }
        if (!targetCampaign || String(targetCampaign?.name ?? "") !== "Black Friday 2026") {
          throw new Error("Protecao Stop Kar: a campanha oficial Black Friday 2026 nao foi confirmada.");
        }
        const targetCampaignStatus = String(targetCampaign?.status ?? "");
        if (!["pending", "started"].includes(targetCampaignStatus)) {
          throw new Error("A campanha oficial Black Friday 2026 nao esta disponivel para adesao.");
        }
  
        const damiaoStarted: any[] = [];
        const semPrecoExplicito: string[] = [];
        const targetCandidates: any[] = [];
        const targetStarted: any[] = [];
        // Clientes que ainda exponham o esquema antigo podem enviar o escopo
        // no motivo no formato LOTE_BLACK_2026:MLB123,MLB456|justificativa.
        // O mesmo limite e as mesmas validacoes de elegibilidade se aplicam.
        const matchLoteMotivo = String(motivo ?? "").match(
          /^LOTE_black_2026:\s*(MLB\d+(?:\s*,\s*MLB\d+)*)\s*\|/i
        );
        const selectedItemIds =
          item_ids?.length ? item_ids : matchLoteMotivo?.[1]?.split(/\s*,\s*/);
        if (selectedItemIds && (selectedItemIds.length > 5 ||
          selectedItemIds.some((id: string) => !/^MLB\d+$/.test(id)))) {
          throw new Error("Lote Black Friday 2026 invalido: informe de 1 a 5 MLBs.");
        }
        if (deal_price !== undefined && selectedItemIds?.length !== 1) {
          throw new Error("deal_price explicito exige exatamente um item_id.");
        }
        const idsComPrecoExplicito = Object.keys(deal_prices ?? {});
        if (idsComPrecoExplicito.length && (!selectedItemIds?.length ||
          idsComPrecoExplicito.some((id) => !selectedItemIds.includes(id)))) {
          throw new Error("deal_prices deve conter apenas MLBs presentes no lote selecionado.");
        }
        if (component_skus?.length && selectedItemIds?.length !== 1) {
          throw new Error("component_skus exige exatamente um item_id.");
        }
        if (selectedItemIds?.length) {
          // Escopo restrito: cada MLB precisa comprovar individualmente
          // promocao SK started e convite DEAL candidate, ou DEAL started.
          for (const itemId of [...new Set(selectedItemIds)]) {
            const promotions = await getItemPromotions(env, itemId);
            const source = promotions.find(
              (row: any) =>
                promotionIdOf(row) === sourcePromotionId &&
                String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "SELLER_CAMPAIGN" &&
                String(row?.status ?? "") === "started"
            );
            const target = promotions.find(
              (row: any) =>
                promotionIdOf(row) === targetPromotionId &&
                String(row?.type ?? row?.promotion_type ?? "").toUpperCase() === "DEAL"
            );
            const precoExplicitado = deal_prices?.[itemId] ??
              (selectedItemIds?.length === 1 ? deal_price : undefined);
            const statusOferta = String(target?.status ?? "");
            const precoInformado = precoExplicitado !== undefined;
            const ofertaDisponivel = ["candidate", "started", "pending"].includes(statusOferta);
            // MLB explicitamente selecionado pode atualizar DEAL ja ativo/programado.
            if (ofertaDisponivel && precoInformado) {
              damiaoStarted.push({
                id: itemId,
                price: Number(precoExplicitado),
                status: "explicit_price",
                origem_preco: "deal_prices_ou_deal_price"
              });
            } else if (source && statusOferta === "candidate") {
              damiaoStarted.push({ ...source, id: itemId });
            } else if (statusOferta === "candidate") {
              semPrecoExplicito.push(itemId);
            }
            if (statusOferta === "candidate" || (ofertaDisponivel && precoInformado)) {
              targetCandidates.push({ ...target, id: itemId });
            }
            if (statusOferta === "started") targetStarted.push({ ...target, id: itemId });
          }
        } else {
          const pages = await Promise.all([
            fetchPromotionItems(sourcePromotionId, "SELLER_CAMPAIGN", "started"),
            fetchPromotionItems(targetPromotionId, "DEAL", "candidate"),
            fetchPromotionItems(targetPromotionId, "DEAL", "started")
          ]);
          damiaoStarted.push(...pages[0]);
          targetCandidates.push(...pages[1]);
          targetStarted.push(...pages[2]);
        }
  
        const candidateById = new Map(
          targetCandidates.map((entry: any) => [String(entry?.id), entry])
        );
        const startedIds = new Set(targetStarted.map((entry: any) => String(entry?.id)));
        const alreadyStarted = damiaoStarted.filter((entry: any) =>
          startedIds.has(String(entry?.id))
        );
        const blocked: any[] = semPrecoExplicito.map((item_id) => ({ item_id, motivo: "preco_explicito_necessario_sem_campanha_origem" }));
        const eligible: Array<{
          item_id: string;
          deal_price: number;
          original_price: number | null;
          min_discounted_price: number | null;
          max_discounted_price: number | null;
          suggested_discounted_price: number | null;
          atualizar_oferta_existente: boolean;
          preco_anterior_oferta: number | null;
        }> = [];
  
        for (const source of damiaoStarted) {
          const itemId = String(source?.id ?? "");
          if (!itemId || (startedIds.has(itemId) && source?.status !== "explicit_price")) continue;
          const candidate = candidateById.get(itemId);
          if (!candidate) {
            blocked.push({ item_id: itemId, motivo: "sem_convite_black_2026" });
            continue;
          }
  
          const price = Number(source?.price);
          const statusAtualOferta = String(candidate?.status ?? "");
          const atualizarOfertaExistente = ["started", "pending"].includes(statusAtualOferta);
          const precoAtualOferta = Number(candidate?.price);
          if (atualizarOfertaExistente && (
            source?.status !== "explicit_price" ||
            !Number.isFinite(precoAtualOferta) ||
            precoAtualOferta <= 0 ||
            !Number.isFinite(price) ||
            price >= precoAtualOferta - 0.000001
          )) {
            blocked.push({
              item_id: itemId,
              motivo: "atualizacao_deal_exige_preco_explicito_menor_que_atual",
              preco_atual: Number.isFinite(precoAtualOferta) ? precoAtualOferta : null,
              preco_solicitado: Number.isFinite(price) ? price : null
            });
            continue;
          }
          const minPrice = Number(candidate?.min_discounted_price);
          const maxPrice = Number(candidate?.max_discounted_price);
          const hasMin = Number.isFinite(minPrice) && minPrice > 0;
          const hasMax = Number.isFinite(maxPrice) && maxPrice > 0;
          const validPrice =
            Number.isFinite(price) &&
            price > 0 &&
            (!hasMin || price >= minPrice) &&
            (!hasMax || price <= maxPrice);
  
          if (!validPrice) {
            blocked.push({
              item_id: itemId,
              motivo: "preco_damiao_fora_da_faixa_black_2026",
              deal_price: Number.isFinite(price) ? price : null,
              min_discounted_price: hasMin ? minPrice : null,
              max_discounted_price: hasMax ? maxPrice : null
            });
            continue;
          }
  
          eligible.push({
            item_id: itemId,
            deal_price: price,
            atualizar_oferta_existente: atualizarOfertaExistente,
            preco_anterior_oferta: atualizarOfertaExistente ? precoAtualOferta : null,
            original_price: Number.isFinite(Number(candidate?.original_price))
              ? Number(candidate.original_price)
              : null,
            min_discounted_price: hasMin ? minPrice : null,
            max_discounted_price: hasMax ? maxPrice : null,
            suggested_discounted_price: Number.isFinite(
              Number(candidate?.suggested_discounted_price)
            )
              ? Number(candidate.suggested_discounted_price)
              : null
          });
        }
  
        // Somente aderir a DEALs quando a margem estiver validada com
        // custo real Tray, tarifa oficial ML e frete estimado no preco do DEAL.
        // Qualquer custo ausente bloqueia o item sem modificar precos.
        const safeBatch: Array<(typeof eligible)[number] & {
          seller_sku: string;
          custo_produto: number;
          comissao: number;
          frete_estimado: number;
          margem_liquida_percentual: number;
          ads_ativo: boolean;
          ads_status_confirmado: boolean;
          ads_reserva_percentual: number;
          custo_fonte: string;
        }> = [];
        let margemVerificada = 0;
        const margemMinimaPercentual = Number(margem_minima_percentual ?? 10);
        const impostoPercentual = 11;
        const adsReservaPercentualPadrao = Number(ads_reserva_percentual ?? 10);
  
        for (const entry of eligible) {
          if (safeBatch.length >= batchLimit) break;
          margemVerificada += 1;
          try {
            const item = await meliGet(env, "/items/" + encodeURIComponent(entry.item_id));
            if (
              String(item?.id ?? "") !== entry.item_id ||
              String(item?.seller_id ?? "") !== String(me?.id ?? "") ||
              item?.status !== "active" ||
              !(Number(item?.available_quantity) > 0)
            ) {
              throw new Error("anuncio_nao_ativo_ou_sem_estoque");
            }
            if (Array.isArray(item?.variations) && item.variations.length > 0) {
              throw new Error("variacoes_exigem_conferencia_individual_de_custo");
            }
            const sku = String(getSellerSku(item) ?? "").trim();
            if (!sku) throw new Error("sku_ausente");
  
            const listingType = String(item?.listing_type_id ?? "");
            const logisticType = String(item?.shipping?.logistic_type ?? "");
            const shippingMode = String(item?.shipping?.mode ?? "");
            const categoryId = String(item?.category_id ?? "");
            const freeShipping = item?.shipping?.free_shipping;
            if (
              !["gold_special", "gold_pro"].includes(listingType) ||
              !logisticType ||
              !shippingMode ||
              !categoryId ||
              typeof freeShipping !== "boolean"
            ) {
              throw new Error("dados_logisticos_ou_tipo_anuncio_incompletos");
            }
  
            let custoProduto: number;
            let custoFonte = "tray_sku";
            const usarComponentes =
              selectedItemIds?.length === 1 &&
              selectedItemIds[0] === entry.item_id &&
              Array.isArray(component_skus) &&
              component_skus.length > 0;

            if (usarComponentes) {
              let somaComponentes = 0;
              for (const componentSku of component_skus) {
                const respostaComponente = await trayGet(env, "products", {
                  reference: String(componentSku).trim(),
                  limit: "20"
                });
                const componentesExatos = trayProductRows(respostaComponente)
                  .map((row: any) => trayProductObject(row))
                  .filter((product: any) =>
                    String(product?.reference ?? "").trim() === String(componentSku).trim()
                  );
                if (componentesExatos.length !== 1) {
                  throw new Error("componente_Tray_ausente_ou_duplicado:" + componentSku);
                }
                const custoComponente = Number(componentesExatos[0]?.cost_price);
                if (!Number.isFinite(custoComponente) || custoComponente <= 0) {
                  throw new Error("custo_componente_Tray_invalido:" + componentSku);
                }
                somaComponentes += custoComponente;
              }
              custoProduto = somaComponentes;
              custoFonte = "tray_component_skus";
            } else {
              const trayResponse = await trayGet(env, "products", {
                reference: sku,
                limit: "20"
              });
              let produtosExatos = trayProductRows(trayResponse)
                .map((row: any) => trayProductObject(row))
                .filter((product: any) => String(product?.reference ?? "").trim() === sku);
              if (produtosExatos.length !== 1) {
                const trayIdsVerificados: Record<string, {
                  id: string; tipo: string; modelo: string
                }> = {
                  MLB6845184786: { id: "183", tipo: "calota", modelo: "ka" },
                  MLB5342636261: { id: "125", tipo: "lanterna", modelo: "gol" },
                  MLB5337657429: { id: "583", tipo: "lanterna", modelo: "s10" },
                  MLB5336580317: { id: "587", tipo: "lanterna", modelo: "s10" },
                  MLB5336579099: { id: "585", tipo: "lanterna", modelo: "s10" },
                  MLB5336038509: { id: "519", tipo: "lanterna", modelo: "ranger" },
                  MLB5336006439: { id: "513", tipo: "lanterna", modelo: "ranger" }
                };
                const autorizado = trayIdsVerificados[entry.item_id];
                const conferir = (valor: unknown, termo: string) => {
                  const v = String(valor ?? "").normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "").toLowerCase();
                  return new RegExp("(^|[^a-z0-9])" + termo + "([^a-z0-9]|$)").test(v);
                };
                if (
                  autorizado &&
                  sku === autorizado.id &&
                  String(item?.seller_custom_field ?? "").trim() === autorizado.id &&
                  conferir(item?.title, autorizado.tipo) &&
                  conferir(item?.title, autorizado.modelo)
                ) {
                  const respostaPorId = await trayGet(env, "products", {
                    id: autorizado.id,
                    limit: "2"
                  });
                  produtosExatos = trayProductRows(respostaPorId)
                    .map((row: any) => trayProductObject(row))
                    .filter((product: any) =>
                      String(product?.id ?? "") === autorizado.id &&
                      String(product?.reference ?? "").trim().length > 0 &&
                      Number(product?.cost_price) > 0 &&
                      conferir(product?.name, autorizado.tipo) &&
                      conferir(product?.name, autorizado.modelo)
                    );
                }
              }
              if (produtosExatos.length !== 1) {
                throw new Error("referencia_Tray_ausente_ou_duplicada");
              }
              custoProduto = Number(produtosExatos[0]?.cost_price);
              if (!Number.isFinite(custoProduto) || custoProduto <= 0) {
                throw new Error("custo_Tray_invalido");
              }
            }
  
            const [freteData, taxaData] = await Promise.all([
              meliGet(
                env,
                "/users/" + encodeURIComponent(String(me.id)) + "/shipping_options/free",
                {
                  item_id: entry.item_id,
                  item_price: String(entry.deal_price),
                  listing_type_id: listingType,
                  mode: shippingMode,
                  condition: String(item?.condition ?? "new"),
                  logistic_type: logisticType,
                  free_shipping: String(freeShipping),
                  verbose: "true"
                }
              ),
              meliGet(env, "/sites/MLB/listing_prices", {
                price: String(entry.deal_price),
                category_id: categoryId,
                listing_type_id: listingType,
                currency_id: String(item?.currency_id ?? "BRL"),
                logistic_type: logisticType,
                shipping_mode: shippingMode,
                channel: "marketplace"
              })
            ]);
            const valorFrete = freteData?.coverage?.all_country?.list_cost;
            const taxas = Array.isArray(taxaData) ? taxaData : [taxaData];
            const taxaEscolhida = taxas.find(
              (row: any) => String(row?.listing_type_id ?? "") === listingType
            );
            const valorComissao = taxaEscolhida?.sale_fee_amount;
            if (valorFrete == null || valorComissao == null) {
              throw new Error("frete_ou_comissao_nao_confirmados");
            }
            const freteEstimado = Number(valorFrete);
            const comissao = Number(valorComissao);
            if (
              !Number.isFinite(freteEstimado) ||
              freteEstimado < 0 ||
              !Number.isFinite(comissao) ||
              comissao < 0
            ) {
              throw new Error("frete_ou_comissao_nao_confirmados");
            }
  
            let adsAtivo = false;
            let adsStatusConfirmado = false;
            try {
              const advertiser = await getProductAdsAdvertiser(env);
              const adGroups = await getProductAdsAdGroupsForItem(
                env,
                advertiser,
                entry.item_id
              );
              adsAtivo = adGroups.some(
                (group: any) => String(group?.status ?? "").toUpperCase() === "ACTIVE"
              );
              adsStatusConfirmado = true;
            } catch {}
  
            // Precificacao conservadora: reserva 10% para Ads mesmo se o anuncio estiver pausado.
            const adsReservaPercentualItem = adsReservaPercentualPadrao;
  
            const preco = entry.deal_price;
            const lucro =
              preco -
              custoProduto -
              freteEstimado -
              comissao -
              preco * ((impostoPercentual + adsReservaPercentualItem) / 100);
            const margem = (lucro / preco) * 100;
            if (!Number.isFinite(margem) || margem + 0.000001 < margemMinimaPercentual) {
              blocked.push({
                item_id: entry.item_id,
                motivo: "margem_inferior_a_10_percent",
                margem_liquida_percentual: Number.isFinite(margem)
                  ? Number(margem.toFixed(2))
                  : null,
                deal_price: preco
              });
              continue;
            }
  
            safeBatch.push({
              ...entry,
              seller_sku: sku,
              custo_produto: custoProduto,
              comissao,
              frete_estimado: freteEstimado,
              margem_liquida_percentual: Number(margem.toFixed(2)),
              ads_ativo: adsAtivo,
              ads_status_confirmado: adsStatusConfirmado,
              ads_reserva_percentual: adsReservaPercentualItem,
              custo_fonte: custoFonte
            });
          } catch (error) {
            blocked.push({
              item_id: entry.item_id,
              motivo: "validacao_de_margem_indisponivel",
              detalhe: error instanceof Error ? error.message : String(error)
            });
          }
        }
        const batch = safeBatch;
        const preview = {
          acao: confirmar ? "gravar" : "simulacao",
          origem: {
            id: sourcePromotionId,
            nome: sourceCampaign?.name ?? "Damiao",
            tipo: "SELLER_CAMPAIGN",
            itens_ativos: damiaoStarted.length
          },
          destino: {
            id: targetPromotionId,
            nome: targetCampaign?.name ?? "Black Friday 2026",
            tipo: "DEAL",
            status: targetCampaign?.status ?? null
          },
          ja_ativos_na_black_2026: alreadyStarted.length,
          elegiveis_por_convite_e_preco: eligible.length,
          margem_verificada: margemVerificada,
          margem_minima_percentual: margemMinimaPercentual,
          imposto_percentual: impostoPercentual,
          ads_reserva_percentual_padrao: adsReservaPercentualPadrao,
          preco_explicito_black_2026: deal_price ?? null,
          deal_prices: deal_prices ?? {},
          component_skus: component_skus ?? [],
          elegiveis_restantes: safeBatch.length,
          pendentes_de_validacao_de_margem: Math.max(0, eligible.length - margemVerificada),
          bloqueados: blocked.length,
          limite_lote: batchLimit,
          lote_preparado: batch.length,
          atualizacoes_de_preco_preparadas: batch.filter((entry) => entry.atualizar_oferta_existente).length,
          proximos_itens: batch,
          bloqueios: blocked.slice(0, 25),
          escrita_promocoes_habilitada: promotionWritesEnabled(env)
        };
  
        if (!confirmar) return textResult(preview);
        if (!motivo || motivo.trim().length < 5) {
          throw new Error("Para incluir os anuncios na Black Friday 2026, informe um motivo com pelo menos 5 caracteres.");
        }
        requirePromotionWritesEnabled(env);
  
        const results: Array<{
          item_id: string;
          deal_price: number;
          status: "enviado" | "falhou";
          endpoint?: string;
          resposta?: unknown;
          erro?: string;
        }> = [];
  
        for (const entry of batch) {
          try {
            const write = await meliWrite(
              env,
              entry.atualizar_oferta_existente ? "PUT" : "POST",
              `/seller-promotions/items/${encodeURIComponent(entry.item_id)}?app_version=v2`,
              {
                deal_price: entry.deal_price,
                promotion_id: targetPromotionId,
                promotion_type: "DEAL"
              }
            );
            results.push({
              item_id: entry.item_id,
              deal_price: entry.deal_price,
              status: "enviado",
              endpoint: write.path_used,
              resposta: write.data
            });
          } catch (error) {
            results.push({
              item_id: entry.item_id,
              deal_price: entry.deal_price,
              status: "falhou",
              erro: error instanceof Error ? error.message : String(error)
            });
          }
        }
  
        // Consulta o status de cada item individualmente, para evitar dezenas
        // de chamadas paginadas que podem estourar o limite do Cloudflare Worker.
        const confirmedResults = [];
        for (const entry of results) {
          let campanha: any = null;
          let verificacaoErro: string | null = null;
          try {
            const promocoes = await getItemPromotions(env, entry.item_id);
            campanha = promocoes.find(
              (promotion: any) =>
                promotionIdOf(promotion) === targetPromotionId &&
                String(promotion?.type ?? promotion?.promotion_type ?? "").toUpperCase() === "DEAL"
            );
          } catch (error) {
            verificacaoErro = error instanceof Error ? error.message : String(error);
          }
          const precoAtual = campanha?.price == null ? null : Number(campanha.price);
          const precoConfere =
            precoAtual !== null &&
            Number.isFinite(precoAtual) &&
            Math.abs(precoAtual - entry.deal_price) < 0.011;
          confirmedResults.push({
            ...entry,
            preco_black_2026_confirmado: precoAtual,
            preco_confere: precoConfere,
            status_black_2026: campanha?.status ?? null,
            verificacao_erro: verificacaoErro,
            confirmado_na_black_2026:
              ["pending", "started"].includes(String(campanha?.status ?? "")) &&
              precoConfere
          });
        }
        const confirmedCount = confirmedResults.filter(
          (entry) => entry.confirmado_na_black_2026
        ).length;
        const audit_id = await recordOperationAudit(env, "promotion:deal-black_2026:audit", {
          tipo: "deal_black_2026_join_batch",
          origem: sourcePromotionId,
          destino: targetPromotionId,
          motivo: motivo.trim(),
          lote_solicitado: batch.length,
          confirmados: confirmedCount,
          resultados: confirmedResults
        });
  
        return textResult({
          ...preview,
          acao: "gravado",
          audit_id,
          enviados: results.filter((entry) => entry.status === "enviado").length,
          falhas: results.filter((entry) => entry.status === "falhou").length,
          confirmados_na_black_2026: confirmedCount,
          restantes_estimados: Math.max(0, eligible.length - confirmedCount),
          resultados: confirmedResults
        });
      }
    );
  

  server.registerTool(
    "participar_oferta_relampago",
    {
      description:
        "Inclui um item em uma oferta oficial LIGHTNING somente quando o Mercado Livre o disponibilizou como candidato. Exige preco e estoque reservado.",
      inputSchema: {
        item_id: z.string().regex(/^(MLB|MLBU)\d+$/),
        deal_price: z.number().positive(),
        stock: z.number().int().positive(),
        mlb_id: z.string().regex(/^MLB\d+$/).optional(),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, deal_price, stock, mlb_id, confirmar, motivo }) => {
      const chosen = await chooseListingForWrite(env, item_id, mlb_id);
      if (!chosen.selected) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem: "Escolha o mlb_id candidato a oferta relampago.",
          items: chosen.resolved.items.map((item: any) => ({
            mlb: item?.id ?? null,
            title: item?.title ?? null
          }))
        });
      }
      const item = chosen.selected;
      const promos = await getItemPromotions(env, String(item.id));
      const lightning = promos.filter(
        (entry: any) =>
          String(entry?.type ?? entry?.promotion_type ?? "").toUpperCase() === "LIGHTNING"
      );
      const candidate = lightning.find(
        (entry: any) => String(entry?.status ?? "").toLowerCase() === "candidate"
      );
      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        mlb: item.id,
        deal_price: Number(deal_price),
        stock,
        lightning_disponiveis: lightning.map((entry: any) => compactPromotionItem(entry)),
        candidato: Boolean(candidate),
        escrita_promocoes_habilitada: promotionWritesEnabled(env)
      };
      if (!candidate) {
        return textResult({
          ...preview,
          acao: "bloqueado_sem_convite",
          mensagem:
            "O Mercado Livre nao disponibilizou este item como candidato LIGHTNING. A integracao nao cria convites de oferta relampago."
        });
      }
      if (!confirmar) return textResult(preview);
      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para participar da oferta relampago, informe um motivo com pelo menos 5 caracteres.");
      }
      requirePromotionWritesEnabled(env);
      const write = await meliWrite(
        env,
        "POST",
        `/seller-promotions/items/${encodeURIComponent(String(item.id))}?app_version=v2`,
        {
          deal_price: Number(deal_price),
          stock: Number(stock),
          promotion_type: "LIGHTNING"
        }
      );
      const afterPromos = await getItemPromotions(env, String(item.id));
      const audit_id = await recordOperationAudit(env, "promotion:lightning:audit", {
        tipo: "lightning_join",
        item_id: item.id,
        deal_price: Number(deal_price),
        stock: Number(stock),
        motivo: motivo.trim(),
        antes: lightning.map((entry: any) => compactPromotionItem(entry)),
        depois: afterPromos.map((entry: any) => compactPromotionItem(entry)),
        endpoint: write.path_used
      });
      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        resposta_api: write.data,
        promocoes_depois: afterPromos.map((entry: any) => compactPromotionItem(entry))
      });
    }
  );


  // Auditoria da integracao conectada ao proprio ChatGPT. Exclusivamente GET.
  // Importante: nao ha equivalencia comprovada entre um desvio de medida
  // observado na API e a lista interna "dimensoes incorretas" do painel.
  server.registerTool(
    "atualizar_dimensoes_anuncio",
    {
      description: "Consulta ou altera exclusivamente os quatro atributos de embalagem declarados pelo vendedor no Mercado Livre. Somente ME2 sem Full e sem variacoes. Exige SKU, medidas reais do pacote, confirmacao explicita e motivo para gravar; verifica resultado por GET.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/),
        sku: z.string().min(1),
        altura_cm: z.number().int().positive().max(300),
        largura_cm: z.number().int().positive().max(300),
        comprimento_cm: z.number().int().positive().max(300),
        peso_g: z.number().int().positive().max(50000),
        confirmar: z.boolean().optional().default(false),
        embalagem_real_confirmada: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, sku, altura_cm, largura_cm, comprimento_cm, peso_g, confirmar, embalagem_real_confirmada, motivo }) => {
      const path = `/items/${item_id}`;
      const params = { include_attributes: "all", include_internal_attributes: "true" };
      const me = await meliGet(env, "/users/me");
      const item = await meliGet(env, path, params);
      if (!me?.id || String(item?.seller_id) !== String(me.id))
        throw new Error("Anuncio nao pertence a conta autorizada.");
      if (String(getSellerSku(item) ?? "").trim() !== sku.trim())
        throw new Error("SKU nao confere; nenhuma alteracao realizada.");
      if (!["active", "paused"].includes(String(item?.status)))
        throw new Error("Status do anuncio nao elegivel.");
      if (item?.shipping?.mode !== "me2" || !["cross_docking", "xd_drop_off", "drop_off", "self_service"].includes(String(item?.shipping?.logistic_type)))
        throw new Error("Logistica nao elegivel; Full e modalidades desconhecidas bloqueadas.");
      if (item?.variations?.length) throw new Error("Anuncios com variacoes bloqueados.");
      const expected = {
        SELLER_PACKAGE_HEIGHT: altura_cm,
        SELLER_PACKAGE_WIDTH: largura_cm,
        SELLER_PACKAGE_LENGTH: comprimento_cm,
        SELLER_PACKAGE_WEIGHT: peso_g
      };
      const attrs = Object.entries(expected).map(([id, n]) => ({ id, value_name: `${n} ${id.endsWith("WEIGHT") ? "g" : "cm"}` }));
      const extract = (raw: any) => Object.fromEntries(Object.keys(expected).map(id => {
        const a = (Array.isArray(raw?.attributes) ? raw.attributes : []).find((x: any) => x?.id === id);
        const unit = id.endsWith("WEIGHT") ? "g" : "cm";
        const st = a?.value_struct ?? a?.values?.[0]?.struct;
        const match = String(a?.value_name ?? "").trim().match(/^(\d+(?:[.,]\d+)?)\s*(cm|g)?$/i);
        const n = st && String(st.unit).toLowerCase() === unit ? Number(st.number) :
          match && (!match[2] || match[2].toLowerCase() === unit) ? Number(match[1].replace(",", ".")) : null;
        return [id, n];
      }));
      const antes = extract(item);
      const equal = (actual: Record<string, unknown>) => Object.entries(expected).every(([id, n]) => actual[id] === n);
      if (equal(antes)) return textResult({ item_id, sku, confirmado: true, alterado: false, antes, depois: antes });
      if (!confirmar) return textResult({ item_id, sku, somente_leitura: true, antes, proposto: expected, aviso: "Confirme medidas reais da embalagem, nao apenas da peca; a API pode rejeitar limites ou atributos imutaveis." });
      requireListingWritesEnabled(env);
      if (!embalagem_real_confirmada || !motivo || motivo.trim().length < 10)
        throw new Error("Confirme a embalagem real e informe motivo com pelo menos 10 caracteres.");
      const write = await meliWrite(env, "PUT", path, { attributes: attrs });
      const after = await meliGet(env, path, params);
      const depois = extract(after);
      const preservados = ["price", "available_quantity", "title", "listing_type_id", "status"].every(k => item[k] === after[k]);
      return textResult({ item_id, sku, antes, proposto: expected, depois, confirmado: equal(depois) && preservados, campos_principais_preservados: preservados, motivo, aviso: equal(depois) ? "Medidas declaradas conferidas; alertas do painel e afericoes logisticas nao confirmados." : "API nao refletiu todas as medidas. Nao repetir automaticamente.", resposta_api: { warnings: write.data?.warnings ?? [] } });
    }
  );

  server.registerTool(
    "auditar_dimensoes_anuncios",
    {
      description: "Audita diretamente nesta integracao do ChatGPT as medidas declaradas e aferidas pelo Mercado Livre, inclusive Full. Lista divergencias candidatas, sem alegar que sejam exatamente os alertas do painel. Apenas leitura; nao modifica anuncios.",
      inputSchema: {
        status: z.enum(["active", "paused", "all"]).optional().default("all"),
        offset: z.number().int().min(0).optional().default(0),
        limite: z.number().int().min(1).max(30).optional().default(20),
        apenas_divergentes: z.boolean().optional().default(false),
        apenas_full: z.boolean().optional().default(false)
      }
    },
    async ({ status, offset, limite, apenas_divergentes, apenas_full }) => {
      const me = await meliGet(env, "/users/me");
      const seller = String(me?.id || "");
      if (!/^\d+$/.test(seller)) throw new Error("Nao foi possivel identificar a conta vendedora.");
      const search = await meliGet(env, `/users/${seller}/items/search`, {
        ...(status === "all" ? {} : { status }),
        limit: String(limite),
        offset: String(offset)
      });
      const ids = (Array.isArray(search?.results) ? search.results : [])
        .map((x: any) => String(typeof x === "string" ? x : x?.id || ""))
        .filter((id: string) => /^MLB\d+$/.test(id));
      const parseField = (arr: any[], id: string, unit: "cm" | "g") => {
        const attr = arr.find((a: any) => a?.id === id);
        if (!attr) return null;
        const struct = attr.value_struct ?? attr.values?.[0]?.struct;
        if (struct && typeof struct.number === "number") {
          const u = String(struct.unit ?? unit).toLowerCase();
          if (u === unit && Number.isFinite(struct.number) && struct.number > 0)
            return struct.number;
        }
        const match = String(attr.value_name ?? "").trim()
          .match(/^(\d+(?:[.,]\d+)?)\s*(cm|g)?$/i);
        if (!match || (match[2] && match[2].toLowerCase() !== unit)) return null;
        const value = Number(match[1].replace(",", "."));
        return Number.isFinite(value) && value > 0 ? value : null;
      };
      const measure = (attrs: any[], prefix: string) => ({
        altura_cm: parseField(attrs, prefix + "HEIGHT", "cm"),
        largura_cm: parseField(attrs, prefix + "WIDTH", "cm"),
        comprimento_cm: parseField(attrs, prefix + "LENGTH", "cm"),
        peso_g: parseField(attrs, prefix + "WEIGHT", "g")
      });
      const rows: any[] = [];
      const errors: any[] = [];
      // Lotes pequenos evitam explosao de requisicoes e rate limiting.
      for (let start = 0; start < ids.length; start += 5) {
        const selected = ids.slice(start, start + 5);
        const responses = await Promise.allSettled(selected.map((id: string) =>
          meliGet(env, `/items/${id}`, {
            include_attributes: "all",
            include_internal_attributes: "true"
          })
        ));
        responses.forEach((result, index) => {
          const id = selected[index];
          if (result.status !== "fulfilled") {
            errors.push({ item_id: id, erro: "Falha ao consultar atributos do anuncio" });
            return;
          }
          const item = result.value;
          const attrs = Array.isArray(item?.attributes) ? item.attributes : [];
          const sellerPackage = measure(attrs, "SELLER_PACKAGE_");
          const mlPackage = measure(attrs, "PACKAGE_");
          const sellerValues = [sellerPackage.altura_cm, sellerPackage.largura_cm,
            sellerPackage.comprimento_cm, sellerPackage.peso_g];
          const mlValues = [mlPackage.altura_cm, mlPackage.largura_cm,
            mlPackage.comprimento_cm, mlPackage.peso_g];
          const sellerComplete = sellerValues.every((v: any) => v !== null);
          const mlComplete = mlValues.every((v: any) => v !== null);
          const dimensionalVolume = (p: any) => p.altura_cm * p.largura_cm * p.comprimento_cm;
          const volumeDifference = sellerComplete && mlComplete
            ? Math.abs(dimensionalVolume(sellerPackage) - dimensionalVolume(mlPackage))
                / Math.max(dimensionalVolume(mlPackage), 1)
            : null;
          const weightDifference = sellerPackage.peso_g && mlPackage.peso_g
            ? Math.abs(sellerPackage.peso_g - mlPackage.peso_g) / Math.max(mlPackage.peso_g, 1)
            : null;
          const reasons = [];
          if (!sellerComplete) reasons.push("declaracao_incompleta");
          if (volumeDifference !== null && volumeDifference > 0.2)
            reasons.push("volume_divergente_maior_que_20_percent");
          if (weightDifference !== null && weightDifference > 0.2)
            reasons.push("peso_divergente_maior_que_20_percent");
          const logistic = String(item?.shipping?.logistic_type || "");
          const shippingRaw = item?.shipping?.dimensions ?? null;
          rows.push({
            item_id: id, titulo: item?.title || null, sku: getSellerSku(item),
            status: item?.status || null, logistica: logistic,
            full: logistic === "fulfillment",
            medidas_declaradas: sellerPackage,
            medidas_medidas_ml: mlPackage,
            fonte_medicao: attrs.find((a: any) => a?.id === "PACKAGE_DATA_SOURCE")?.value_name ?? null,
            medidas_shipping: typeof shippingRaw === "string" ? shippingRaw : null,
            diferenca_volume_percentual: volumeDifference === null ? null : Math.round(volumeDifference * 100),
            diferenca_peso_percentual: weightDifference === null ? null : Math.round(weightDifference * 100),
            motivos_revisao: reasons,
            divergencia_candidata: reasons.length > 0,
            alerta_oficial_dimensoes_incorretas: "nao_disponivel_nesta_rota",
            observacao: "Sinalizacao candidata; nao confirma inclusao na lista de alertas do painel."
          });
        });
      }
      const candidates = rows.filter(x => x.divergencia_candidata);
      const filtered = rows.filter(x => (!apenas_full || x.full) &&
        (!apenas_divergentes || x.divergencia_candidata));
      const total = Number(search?.paging?.total ?? ids.length);
      return textResult({
        somente_leitura: true,
        fonte: "API oficial Mercado Livre /items, atributos publicos e internos",
        conta_vendedora: seller,
        filtros: { status, offset, limite, apenas_divergentes, apenas_full },
        total_anuncios_busca: total,
        consultados: rows.length, candidatos_de_revisao_na_pagina: candidates.length,
        erros_consulta: errors, proximo_offset: offset + limite < total ? offset + limite : null,
        itens: filtered,
        aviso: "Este diagnostico nao acessa diretamente a lista de 31 sinalizados do painel. Medidas diferentes ou ausentes nao provam infracao; confirme contra embalagens fisicas e orientacoes do Mercado Livre."
      });
    }
  );

  server.registerTool(
    "listar_anuncios",
    {
      description:
        "Lista anuncios da conta Stop Kar no Mercado Livre e pode filtrar apenas anuncios que nunca venderam. Retorna titulo, preco, estoque, vendas, SKU, codigo personalizado, logistica, datas e quantidade de fotos.",
      inputSchema: {
        status: z
          .enum(["active", "paused", "closed", "all"])
          .optional()
          .default("active")
          .describe("Status dos anuncios. Use all para nao filtrar por status."),
        somente_sem_vendas: z
          .boolean()
          .optional()
          .default(false)
          .describe("Se true, retorna somente anuncios com sold_quantity igual a zero na pagina consultada."),
        limite: z.number().int().min(1).max(100).optional().default(50),
        offset: z.number().int().min(0).optional().default(0),
        ordenacao: z
          .enum(["last_updated_desc", "last_updated_asc", "price_asc", "price_desc", "available_quantity_desc"])
          .optional()
          .default("last_updated_desc")
      }
    },
    async ({ status, somente_sem_vendas, limite, offset, ordenacao }) => {
      const me = await meliGet(env, "/users/me");
      const currentStatus = status || "active";
      const currentLimit = Number(limite ?? 50);
      const currentOffset = Number(offset ?? 0);
      const currentOrder = ordenacao || "last_updated_desc";

      const search = await meliGet(env, `/users/${encodeURIComponent(String(me.id))}/items/search`, {
        status: currentStatus === "all" ? undefined : currentStatus,
        limit: String(currentLimit),
        offset: String(currentOffset),
        orders: currentOrder
      });

      const ids = Array.isArray(search?.results)
        ? search.results
            .map((result: any) => (typeof result === "string" ? result : result?.id))
            .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
        : [];

      const multiGet = await getItemsBulk(env, ids);
      let items = multiGet.items;
      let detailSource = multiGet.source;
      const detailErrors = [...multiGet.errors];

      if (items.length === 0 && currentStatus === "active") {
        try {
          const siteSearch = await meliGet(env, `/sites/${encodeURIComponent(String(me.site_id || "MLB"))}/search`, {
            seller_id: String(me.id),
            limit: String(currentLimit),
            offset: String(currentOffset),
            sort: currentOrder
          });
          if (Array.isArray(siteSearch?.results) && siteSearch.results.length > 0) {
            items = siteSearch.results;
            detailSource = "site_search_fallback";
          }
        } catch (error) {
          detailErrors.push(`site_search: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const compact = items.map((item: any) => compactListing(item));
      const results = somente_sem_vendas
        ? compact.filter((item: any) => Number(item.sold_quantity ?? 0) === 0)
        : compact;

      const total = Number(search?.paging?.total ?? 0);
      const nextOffset = currentOffset + currentLimit < total ? currentOffset + currentLimit : null;

      return textResult({
        filtro: {
          status: currentStatus,
          somente_sem_vendas: somente_sem_vendas === true,
          ordenacao: currentOrder
        },
        paging: search?.paging ?? {
          total,
          offset: currentOffset,
          limit: currentLimit
        },
        diagnostico: {
          ids_encontrados_na_pagina: ids.length,
          detalhes_encontrados: compact.length,
          fonte_detalhes: detailSource,
          erros_detalhes: detailErrors.slice(0, 5)
        },
        anuncios_consultados_na_pagina: compact.length,
        anuncios_retornados: results.length,
        next_offset: nextOffset,
        results
      });
    }
  );

  server.registerTool(
    "consultar_visitas_anuncio",
    {
      description:
        "Consulta as visitas de um anuncio Mercado Livre em uma janela de ate 150 dias. Util para identificar anuncios sem trafego ou com visitas mas sem vendas.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio"),
        dias: z.number().int().min(1).max(150).optional().default(30),
        data_final: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Data final opcional no formato YYYY-MM-DD")
      }
    },
    async ({ item_id, dias, data_final }) => {
      const visits = await meliGet(env, `/items/${encodeURIComponent(item_id)}/visits/time_window`, {
        last: String(dias ?? 30),
        unit: "day",
        ending: data_final
      });

      return textResult({
        item_id: visits?.item_id ?? item_id,
        date_from: visits?.date_from ?? null,
        date_to: visits?.date_to ?? null,
        total_visits: visits?.total_visits ?? 0,
        last: visits?.last ?? dias ?? 30,
        unit: visits?.unit ?? "day",
        results: Array.isArray(visits?.results) ? visits.results : []
      });
    }
  );

  server.registerTool(
    "consultar_estoque",
    {
      description:
        "Consulta o estoque atual de um anuncio Mercado Livre da Stop Kar, incluindo variacoes quando existirem.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio")
      }
    },
    async ({ item_id }) => {
      const item = await meliGet(env, `/items/${encodeURIComponent(item_id)}`);
      return textResult({
        id: item.id,
        title: item.title,
        status: item.status,
        available_quantity: item.available_quantity,
        sold_quantity: item.sold_quantity,
        inventory_id: item.inventory_id,
        variations: Array.isArray(item.variations)
          ? item.variations.map((variation: any) => ({
              id: variation.id,
              available_quantity: variation.available_quantity,
              sold_quantity: variation.sold_quantity,
              seller_sku: getSellerSku(variation),
              seller_custom_field: variation.seller_custom_field,
              inventory_id: variation.inventory_id
            }))
          : []
      });
    }
  );

  server.registerTool(
    "consultar_preco",
    {
      description: "Consulta o preco atual de um anuncio Mercado Livre da Stop Kar.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio")
      }
    },
    async ({ item_id }) => {
      const item = await meliGet(env, `/items/${encodeURIComponent(item_id)}`);
      return textResult({
        id: item.id,
        title: item.title,
        status: item.status,
        price: item.price,
        base_price: item.base_price,
        original_price: item.original_price,
        currency_id: item.currency_id,
        listing_type_id: item.listing_type_id
      });
    }
  );

  server.registerTool(
    "consultar_vendas",
    {
      description:
        "Consulta pedidos/vendas da conta Mercado Livre da Stop Kar. Por padrao, o periodo usa a data de fechamento/pagamento da venda; opcionalmente pode usar a data de criacao do pedido. Inclui shipping_id quando disponivel. Nao retorna dados pessoais do comprador.",
      inputSchema: {
        data_inicial: z
          .string()
          .optional()
          .describe("Data/hora ISO inicial, por exemplo 2026-09-01T00:00:00-03:00"),
        data_final: z
          .string()
          .optional()
          .describe("Data/hora ISO final, por exemplo 2026-09-15T23:59:59-03:00"),
        status: z.string().optional().describe("Status do pedido, por exemplo paid ou cancelled"),
        criterio_data: z
          .enum(["fechamento", "criacao"])
          .optional()
          .default("fechamento")
          .describe("Criterio do periodo: fechamento usa date_closed e e o padrao; criacao usa date_created."),
        limite: z.number().int().min(1).max(50).optional().default(20)
      }
    },
    async ({ data_inicial, data_final, status, criterio_data, limite }) => {
      const me = await meliGet(env, "/users/me");
      const criterio = criterio_data || "fechamento";
      const filtroInicial = criterio === "criacao" ? "order.date_created.from" : "order.date_closed.from";
      const filtroFinal = criterio === "criacao" ? "order.date_created.to" : "order.date_closed.to";
      const orders = await meliGet(env, "/orders/search", {
        seller: String(me.id),
        [filtroInicial]: data_inicial,
        [filtroFinal]: data_final,
        "order.status": status,
        sort: "date_desc",
        limit: String(limite ?? 20),
        offset: "0"
      });

      const results = Array.isArray(orders?.results)
        ? orders.results.map((order: any) => compactOrder(order))
        : [];

      return textResult({
        periodo: {
          criterio_data: criterio,
          data_inicial: data_inicial ?? null,
          data_final: data_final ?? null
        },
        paging: orders?.paging,
        results
      });
    }
  );

  server.registerTool(
    "consultar_envio_pedido",
    {
      description:
        "Consulta o envio e o prazo maximo de despacho (SLA) de um pedido Mercado Livre da Stop Kar. Retorna shipment_id, status, tipo logistico e expected_date sem dados pessoais do comprador.",
      inputSchema: {
        order_id: z
          .union([z.string().min(3), z.number().int().positive()])
          .describe("Numero do pedido Mercado Livre, por exemplo 2000018481636328")
      }
    },
    async ({ order_id }) => {
      const order = await meliGet(env, `/orders/${encodeURIComponent(String(order_id))}`);
      const enriched = await enrichOrderWithShipments(env, order);
      return textResult(enriched);
    }
  );

  server.registerTool(
    "consultar_envios",
    {
      description:
        "Consulta pedidos da Stop Kar e cruza cada pedido com shipment e SLA para identificar o que ainda precisa ser despachado. Pode filtrar pela data limite de despacho no formato YYYY-MM-DD. Nao retorna dados pessoais do comprador.",
      inputSchema: {
        data_inicial: z
          .string()
          .optional()
          .describe("Data/hora ISO inicial da venda, por exemplo 2026-09-14T00:00:00-03:00"),
        data_final: z
          .string()
          .optional()
          .describe("Data/hora ISO final da venda, por exemplo 2026-09-16T23:59:59-03:00"),
        status: z.string().optional().default("paid").describe("Status do pedido; por padrao paid"),
        data_despacho: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Filtra pelo dia do SLA/expected_date, no formato YYYY-MM-DD"),
        somente_pendentes: z
          .boolean()
          .optional()
          .default(true)
          .describe("Se true, retorna apenas pedidos com envio ainda pendente de despacho"),
        limite: z.number().int().min(1).max(30).optional().default(20)
      }
    },
    async ({ data_inicial, data_final, status, data_despacho, somente_pendentes, limite }) => {
      const me = await meliGet(env, "/users/me");
      const orders = await meliGet(env, "/orders/search", {
        seller: String(me.id),
        "order.date_created.from": data_inicial,
        "order.date_created.to": data_final,
        "order.status": status || "paid",
        sort: "date_desc",
        limit: String(limite ?? 20),
        offset: "0"
      });

      const sourceOrders = Array.isArray(orders?.results) ? orders.results : [];
      const enriched = await Promise.all(
        sourceOrders.map((order: any) => enrichOrderWithShipments(env, order))
      );

      const results = enriched.filter((order: any) => {
        const shipments = Array.isArray(order.shipments) ? order.shipments : [];
        const matching = shipments.filter((shipment: any) => {
          if (somente_pendentes !== false && !shipment.pendente_despacho) return false;
          if (data_despacho) {
            const expectedDate = shipment?.sla?.expected_date;
            if (typeof expectedDate !== "string" || expectedDate.slice(0, 10) !== data_despacho) {
              return false;
            }
          }
          return true;
        });

        order.shipments = matching;
        return matching.length > 0;
      });

      return textResult({
        periodo_vendas: {
          data_inicial: data_inicial ?? null,
          data_final: data_final ?? null,
          status: status || "paid"
        },
        filtro_despacho: data_despacho ?? null,
        somente_pendentes: somente_pendentes !== false,
        total_pedidos: results.length,
        results
      });
    }
  );



  server.registerTool(
    "consultar_ads_venda",
    {
      description:
        "Cruza uma venda/order ou pack da Stop Kar com metricas oficiais de Product Ads na data da venda. Retorna custo do item em Ads, TACOS/ACOS, vendas diretas/indiretas e nivel de confianca da atribuicao. Somente leitura.",
      inputSchema: {
        venda_id: z
          .union([z.string().min(3), z.number().int().positive()])
          .describe("Order ID ou pack_id da venda Mercado Livre"),
        janela_dias: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .default(14)
          .describe("Janela para analisar custo e TACOS do item; padrao 14 dias.")
      }
    },
    async ({ venda_id, janela_dias }) => {
      const me = await meliGet(env, "/users/me");
      const siteId = String(me?.site_id || "MLB");
      const advertiser = await getPadsAdvertiser(env, siteId);

      if (!advertiser?.advertiser_id) {
        return textResult({
          venda_id,
          product_ads_disponivel: false,
          motivo:
            "A conta nao retornou advertiser de Product Ads. Confirme se Mercado Ads/Product Ads esta habilitado para a conta."
        });
      }

      const resolved = await resolveSaleReference(env, venda_id);
      const itemCache = new Map<string, any>();
      const salesDayCache = new Map<string, any>();
      const outputs: any[] = [];

      for (const order of resolved.orders) {
        const saleDate = saoPauloDateOnly(order?.date_closed ?? order?.date_created);
        if (!saleDate) continue;
        const windowDays = Number(janela_dias ?? 14);
        const windowFrom = shiftIsoDate(saleDate, -(windowDays - 1));

        for (const entry of Array.isArray(order?.order_items) ? order.order_items : []) {
          const itemId = String(entry?.item?.id || "");
          if (!itemId) continue;

          const quantity = Number(entry?.quantity ?? 0);
          const unitPrice = Number(entry?.unit_price ?? 0);
          const saleAmount = Number((quantity * unitPrice).toFixed(2));

          const dayKey = `${itemId}|${saleDate}`;
          let salesDay = salesDayCache.get(dayKey);
          if (!salesDay) {
            salesDay = await countItemOrdersOnDate(env, me.id, itemId, saleDate);
            salesDayCache.set(dayKey, salesDay);
          }

          let dayAds = itemCache.get(`day|${dayKey}`);
          if (!dayAds) {
            dayAds = await getAdsRowsForItemPeriod(
              env,
              siteId,
              advertiser.advertiser_id,
              itemId,
              saleDate,
              saleDate
            );
            itemCache.set(`day|${dayKey}`, dayAds);
          }

          let windowAds = itemCache.get(`window|${itemId}|${windowFrom}|${saleDate}`);
          if (!windowAds) {
            windowAds = await getAdsRowsForItemPeriod(
              env,
              siteId,
              advertiser.advertiser_id,
              itemId,
              windowFrom,
              saleDate
            );
            itemCache.set(`window|${itemId}|${windowFrom}|${saleDate}`, windowAds);
          }

          const directSalesDay = Number(dayAds.metrics.direct_items_quantity ?? 0);
          const directAmountDay = Number(dayAds.metrics.direct_amount ?? 0);
          const adsSalesDay = Number(dayAds.metrics.advertising_items_quantity ?? 0);
          const dailyCost = Number(dayAds.metrics.cost ?? 0);
          const windowCost = Number(windowAds.metrics.cost ?? 0);
          const windowDirectSales = Number(windowAds.metrics.direct_items_quantity ?? 0);

          const amountTolerance = Math.max(0.1, saleAmount * 0.02);
          const amountMatches =
            directAmountDay > 0 && Math.abs(directAmountDay - saleAmount) <= amountTolerance;

          let attributionStatus = "indeterminada";
          let attributionConfidence = "baixa";

          if (dayAds.ad_groups.length === 0) {
            attributionStatus = "item_sem_ad_group_product_ads_encontrado";
          } else if (dayAds.rows.length === 0) {
            attributionStatus = "sem_metricas_ads_para_o_item_na_data";
          } else if (directSalesDay <= 0) {
            attributionStatus = "nenhuma_venda_direta_product_ads_detectada_para_o_item_na_data";
            attributionConfidence = "media";
          } else if (
            salesDay.orders_with_item === 1 &&
            directSalesDay === 1 &&
            amountMatches
          ) {
            attributionStatus = "forte_indicio_de_que_esta_venda_foi_direta_via_product_ads";
            attributionConfidence = "alta";
          } else {
            attributionStatus =
              "houve_venda_direta_via_product_ads_no_item_na_data_mas_a_order_exata_nao_e_exposta_pela_api";
            attributionConfidence = "media";
          }

          outputs.push({
            order_id: order?.id ?? null,
            pack_id: order?.pack_id ?? null,
            item_id: itemId,
            title: entry?.item?.title ?? null,
            seller_sku: entry?.item?.seller_sku ?? null,
            quantity,
            unit_price: unitPrice,
            sale_amount: saleAmount,
            sale_fee: entry?.sale_fee ?? null,
            sale_date: saleDate,
            ads: {
              advertiser_id: advertiser.advertiser_id,
              atribuicao: {
                status: attributionStatus,
                confianca: attributionConfidence,
                exata_por_order_id: false,
                observacao:
                  "Product Ads retorna custo e conversoes por item/ad group e periodo, mas nao informa o order_id de cada conversao."
              },
              metricas_no_dia_da_venda: {
                ...dayAds.metrics,
                custo_ads_do_item_no_dia: dailyCost,
                houve_venda_ads_no_dia: adsSalesDay > 0,
                houve_venda_direta_ads_no_dia: directSalesDay > 0
              },
              vendas_reais_do_item_no_dia: salesDay,
              janela: {
                dias: windowDays,
                date_from: windowFrom,
                date_to: saleDate,
                metrics: windowAds.metrics,
                custo_ads_total: windowCost,
                custo_ads_medio_por_venda_direta:
                  windowDirectSales > 0
                    ? Number((windowCost / windowDirectSales).toFixed(2))
                    : null
              },
              erros: [...dayAds.errors, ...windowAds.errors].slice(0, 10)
            }
          });
        }
      }

      return textResult({
        reference_type: resolved.reference_type,
        pack: resolved.pack,
        advertiser: {
          advertiser_id: advertiser.advertiser_id,
          site_id: advertiser.site_id ?? siteId,
          advertiser_name: advertiser.advertiser_name ?? null,
          account_name: advertiser.account_name ?? null
        },
        itens: outputs,
        observacoes: [
          "Metricas de Product Ads podem ter atraso de atualizacao.",
          "A API de Ads nao expoe o order_id da conversao; a atribuicao individual pode ser inferida com alta confianca apenas em alguns casos.",
          "Para precificacao previa, mantenha uma reserva de Ads; para auditoria pos-venda, use o custo/TACOS observado desta consulta."
        ]
      });
    }
  );

  server.registerTool(
    "consultar_custo_frete_envio",
    {
      description:
        "Consulta o custo real de frete cobrado do vendedor em um shipment Mercado Livre. Funciona para ME2, incluindo Full, Flex, Agencia/Places, Coleta/Cross Docking e Drop-off. Somente leitura.",
      inputSchema: {
        shipment_id: z
          .union([z.string().min(3), z.number().int().positive()])
          .describe("ID do shipment/envio Mercado Livre")
      }
    },
    async ({ shipment_id }) => {
      const shipment = await meliGet(
        env,
        `/shipments/${encodeURIComponent(String(shipment_id))}`,
        {},
        { "x-format-new": "true" }
      );

      const costs = await meliGet(
        env,
        `/shipments/${encodeURIComponent(String(shipment_id))}/costs`,
        {},
        { "x-format-new": "true" }
      );

      const senders = Array.isArray(costs?.senders) ? costs.senders : [];
      const sellerCost = senders.reduce((sum: number, sender: any) => {
        const value = Number(sender?.cost);
        return sum + (Number.isFinite(value) ? value : 0);
      }, 0);

      const logisticType = shipment?.logistic?.type ?? shipment?.logistic_type ?? null;

      return textResult({
        shipment_id: shipment?.id ?? shipment_id,
        status: shipment?.status ?? null,
        logistic_type: logisticType,
        logistic_label: logisticLabel(logisticType),
        shipping_mode: shipment?.logistic?.mode ?? shipment?.mode ?? null,
        gross_amount: costs?.gross_amount ?? null,
        seller_cost: Number(sellerCost.toFixed(2)),
        buyer_cost: costs?.receiver?.cost ?? null,
        seller_compensation: Number(
          senders
            .reduce((sum: number, sender: any) => {
              const value = Number(sender?.compensation);
              return sum + (Number.isFinite(value) ? value : 0);
            }, 0)
            .toFixed(2)
        ),
        seller_details: senders.map((sender: any) => ({
          user_id: sender?.user_id ?? null,
          cost: sender?.cost ?? null,
          compensation: sender?.compensation ?? null,
          discounts: Array.isArray(sender?.discounts) ? sender.discounts : []
        })),
        buyer_details: costs?.receiver
          ? {
              user_id: costs.receiver.user_id ?? null,
              cost: costs.receiver.cost ?? null,
              compensation: costs.receiver.compensation ?? null,
              discounts: Array.isArray(costs.receiver.discounts) ? costs.receiver.discounts : []
            }
          : null
      });
    }
  );

  server.registerTool(
    "simular_custo_frete",
    {
      description:
        "Simula o custo aproximado de frete para o vendedor antes de publicar ou editar um anuncio. Aceita Full, Flex e demais modalidades ME2. Informe item_id de um anuncio existente OU dimensoes para um produto novo. Somente leitura.",
      inputSchema: {
        item_id: z
          .string()
          .min(3)
          .optional()
          .describe("Codigo MLB de um anuncio existente. Se omitido, informe dimensoes."),
        dimensoes: z
          .string()
          .min(3)
          .optional()
          .describe("Altura x largura x comprimento em cm, peso em gramas. Exemplo: 9x17x22,462"),
        preco: z.number().positive().optional().describe("Preco final de venda simulado"),
        listing_type_id: z
          .enum(["gold_special", "gold_pro", "free"])
          .optional()
          .describe("gold_special=Classico, gold_pro=Premium"),
        logistic_type: z
          .enum(["drop_off", "cross_docking", "xd_drop_off", "self_service", "turbo", "fulfillment"])
          .optional()
          .describe("Normal/Agencia geralmente xd_drop_off; Flex=self_service; Full=fulfillment"),
        mode: z.string().min(1).optional().default("me2"),
        free_shipping: z
          .boolean()
          .optional()
          .default(true)
          .describe("True se o vendedor oferece frete gratis ao comprador"),
        condition: z.string().min(1).optional().default("new"),
        verbose: z.boolean().optional().default(true)
      }
    },
    async ({
      item_id,
      dimensoes,
      preco,
      listing_type_id,
      logistic_type,
      mode,
      free_shipping,
      condition,
      verbose
    }) => {
      if (!item_id && !dimensoes) {
        throw new Error("Informe item_id de um anuncio existente ou dimensoes para simular um produto novo.");
      }

      const me = await meliGet(env, "/users/me");
      const data = await meliGet(
        env,
        `/users/${encodeURIComponent(String(me.id))}/shipping_options/free`,
        {
          item_id,
          dimensions: dimensoes,
          item_price: typeof preco === "number" ? String(preco) : undefined,
          listing_type_id,
          mode: mode || "me2",
          condition: condition || "new",
          logistic_type,
          free_shipping: String(free_shipping !== false),
          verbose: String(verbose !== false)
        }
      );

      const allCountry = data?.coverage?.all_country ?? null;

      return textResult({
        seller_id: me.id,
        entrada: {
          item_id: item_id ?? null,
          dimensoes: dimensoes ?? null,
          preco: preco ?? null,
          listing_type_id: listing_type_id ?? null,
          logistic_type: logistic_type ?? null,
          logistic_label: logisticLabel(logistic_type),
          mode: mode || "me2",
          free_shipping: free_shipping !== false,
          condition: condition || "new"
        },
        resultado: {
          list_cost: allCountry?.list_cost ?? null,
          currency_id: allCountry?.currency_id ?? "BRL",
          billable_weight: allCountry?.billable_weight ?? null
        },
        raw_coverage: data?.coverage ?? null,
        observacoes: [
          "Este valor e uma estimativa pre-venda.",
          "Para a venda concluida, use consultar_custo_frete_envio e considere seller_cost como o valor definitivo cobrado do vendedor."
        ]
      });
    }
  );

  server.registerTool(
    "listar_promocoes",
    {
      description:
        "Lista campanhas/promocoes disponiveis para a conta Stop Kar no Mercado Livre. Somente leitura. Por padrao retorna campanhas iniciadas (started).",
      inputSchema: {
        status: z
          .enum(["started", "pending", "finished", "all"])
          .optional()
          .default("started")
          .describe("Status da campanha. Use all para retornar todos os status."),
        tipo: z
          .string()
          .min(1)
          .optional()
          .describe("Filtro local opcional pelo tipo da promocao, por exemplo DEAL, PRICE_DISCOUNT, SMART ou SELLER_CAMPAIGN.")
      }
    },
    async ({ status, tipo }) => {
      const me = await meliGet(env, "/users/me");
      const data = await meliGet(
        env,
        `/seller-promotions/users/${encodeURIComponent(String(me.id))}`,
        { app_version: "v2" }
      );

      const campaigns = Array.isArray(data?.results)
        ? data.results
        : Array.isArray(data)
          ? data
          : [];

      const statusFilter = status || "started";
      const typeFilter = tipo?.trim().toUpperCase();

      const results = campaigns
        .filter((campaign: any) => statusFilter === "all" || campaign?.status === statusFilter)
        .filter(
          (campaign: any) =>
            !typeFilter || String(campaign?.type || "").toUpperCase() === typeFilter
        )
        .map((campaign: any) => ({
          id: campaign?.id ?? null,
          type: campaign?.type ?? null,
          sub_type: campaign?.sub_type ?? null,
          status: campaign?.status ?? null,
          name: campaign?.name ?? null,
          start_date: campaign?.start_date ?? null,
          finish_date: campaign?.finish_date ?? null,
          deadline_date: campaign?.deadline_date ?? null,
          benefits: campaign?.benefits ?? null
        }));

      return textResult({
        seller_id: me.id,
        status: statusFilter,
        tipo: typeFilter ?? null,
        total: results.length,
        results
      });
    }
  );

  server.registerTool(
    "consultar_promocoes_anuncio",
    {
      description:
        "Consulta todas as promocoes associadas a um anuncio da Stop Kar, incluindo preco promocional, preco original, percentuais do vendedor/Mercado Livre e campos de boost quando existirem. Somente leitura.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio")
      }
    },
    async ({ item_id }) => {
      const item = await meliGet(env, `/items/${encodeURIComponent(item_id)}`);
      const data = await meliGet(
        env,
        `/seller-promotions/items/${encodeURIComponent(item_id)}`,
        { app_version: "v2" }
      );

      const entries = Array.isArray(data)
        ? data
        : Array.isArray(data?.results)
          ? data.results
          : [];

      return textResult({
        item: {
          id: item?.id ?? item_id,
          title: item?.title ?? null,
          status: item?.status ?? null,
          price: item?.price ?? null,
          base_price: item?.base_price ?? null,
          original_price: item?.original_price ?? null,
          listing_type_id: item?.listing_type_id ?? null,
          category_id: item?.category_id ?? null,
          logistic_type: item?.shipping?.logistic_type ?? null,
          shipping_mode: item?.shipping?.mode ?? null,
          free_shipping: item?.shipping?.free_shipping ?? null
        },
        total: entries.length,
        results: entries.map((entry: any) => compactPromotionItem(entry))
      });
    }
  );

  server.registerTool(
    "listar_itens_promocao",
    {
      description:
        "Lista os anuncios pertencentes a uma campanha do Mercado Livre e mostra preco promocional, preco original, desconto efetivo e participacao do vendedor/Mercado Livre quando disponivel. Somente leitura.",
      inputSchema: {
        promotion_id: z.string().min(2).describe("ID da campanha/promocao"),
        promotion_type: z
          .string()
          .min(2)
          .describe("Tipo da promocao, por exemplo DEAL, MARKETPLACE_CAMPAIGN, PRICE_DISCOUNT, SELLER_CAMPAIGN, SMART ou PRICE_MATCHING"),
        status: z
          .enum(["started", "pending", "candidate"])
          .optional()
          .describe("Filtro opcional pelo status do item na promocao"),
        status_item: z
          .enum(["active", "paused"])
          .optional()
          .describe("Filtro opcional pelo status atual do anuncio"),
        item_id: z.string().min(3).optional().describe("Filtro opcional por codigo MLB"),
        limite: z.number().int().min(1).max(50).optional().default(50),
        search_after: z
          .string()
          .min(1)
          .optional()
          .describe("Cursor de paginacao retornado pela consulta anterior")
      }
    },
    async ({
      promotion_id,
      promotion_type,
      status,
      status_item,
      item_id,
      limite,
      search_after
    }) => {
      const data = await meliGet(
        env,
        `/seller-promotions/promotions/${encodeURIComponent(promotion_id)}/items`,
        {
          promotion_type,
          status,
          status_item,
          item_id,
          app_version: "v2",
          limit: String(limite ?? 50),
          search_after
        }
      );

      const entries = Array.isArray(data?.results)
        ? data.results
        : Array.isArray(data)
          ? data
          : [];

      return textResult({
        promotion_id,
        promotion_type,
        total_retornado: entries.length,
        paging: data?.paging ?? null,
        next_search_after:
          data?.searchAfter ?? data?.search_after ?? data?.paging?.searchAfter ?? null,
        results: entries.map((entry: any) => compactPromotionItem(entry))
      });
    }
  );


  server.registerTool(
    "gerenciar_preco_negocios",
    {
      description:
        "Analisa e configura Preco para Negocios (PxQ percentual B2B) usando a recomendacao oficial do Mercado Livre. Soma custo Tray, reserva imposto/Ads, valida frete, comissao e margem minima antes de gravar. Faz preview por padrao e exige confirmacao para escrita.",
      inputSchema: {
        item_id: z.string().regex(/^MLB\d+$/),
        quantidades: z.array(z.number().int().min(2).max(100)).min(1).max(5).optional().default([2, 5, 10]),
        margem_minima_percentual: z.number().min(0).max(80).optional().default(10),
        imposto_percentual: z.number().min(0).max(50).optional().default(11),
        ads_reserva_percentual: z.number().min(0).max(50).optional().default(0),
        custo_produto: z.number().positive().optional(),
        component_skus: z.array(z.string().min(1)).min(1).max(20).optional(),
        respeitar_estoque_atual: z.boolean().optional().default(true),
        remover_pxq_absoluto: z.boolean().optional().default(false),
        confirmar: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({
      item_id,
      quantidades,
      margem_minima_percentual,
      imposto_percentual,
      ads_reserva_percentual,
      custo_produto,
      component_skus,
      respeitar_estoque_atual,
      remover_pxq_absoluto,
      confirmar,
      motivo
    }) => {
      const chosen = await chooseListingForWrite(env, item_id);
      const item = chosen.selected;
      if (!item) throw new Error("Nao foi possivel localizar o anuncio informado.");

      const availableQuantity = Number(item?.available_quantity ?? 0);
      const requestedQuantities = [...new Set((quantidades ?? [2, 5, 10]).map((q: number) => Number(q)))]
        .filter((q: number) => Number.isInteger(q) && q >= 2 && q <= 100)
        .sort((a: number, b: number) => a - b)
        .slice(0, 5);

      if (requestedQuantities.length === 0) {
        throw new Error("Informe ao menos uma quantidade valida entre 2 e 100.");
      }

      let productCost = Number(custo_produto ?? 0);
      let costSource = custo_produto ? "custo_informado" : "tray_sku";
      const sellerSku = String(getSellerSku(item) ?? "").trim();

      if (!(productCost > 0) && Array.isArray(component_skus) && component_skus.length > 0) {
        let sum = 0;
        for (const componentSku of component_skus) {
          const response = await trayGet(env, "products", {
            reference: String(componentSku).trim(),
            limit: "20"
          });
          const exact = trayProductRows(response)
            .map((row: any) => trayProductObject(row))
            .filter((product: any) =>
              String(product?.reference ?? "").trim() === String(componentSku).trim()
            );
          if (exact.length !== 1) {
            throw new Error("componente_Tray_ausente_ou_duplicado:" + componentSku);
          }
          const componentCost = Number(exact[0]?.cost_price);
          if (!Number.isFinite(componentCost) || componentCost <= 0) {
            throw new Error("custo_componente_Tray_invalido:" + componentSku);
          }
          sum += componentCost;
        }
        productCost = sum;
        costSource = "tray_component_skus";
      }

      if (!(productCost > 0)) {
        if (!sellerSku) {
          throw new Error("Anuncio sem SKU para localizar o custo na Tray. Informe custo_produto ou component_skus.");
        }
        const response = await trayGet(env, "products", {
          reference: sellerSku,
          limit: "20"
        });
        const exact = trayProductRows(response)
          .map((row: any) => trayProductObject(row))
          .filter((product: any) => String(product?.reference ?? "").trim() === sellerSku);
        if (exact.length !== 1) {
          throw new Error("referencia_Tray_ausente_ou_duplicada:" + sellerSku);
        }
        productCost = Number(exact[0]?.cost_price);
        if (!Number.isFinite(productCost) || productCost <= 0) {
          throw new Error("custo_Tray_invalido:" + sellerSku);
        }
      }

      const pricesBefore = await meliGet(
        env,
        `/items/${encodeURIComponent(String(item.id))}/prices`,
        { display_version: "true" },
        { "show-all-prices": "true" }
      );

      const version = Number(pricesBefore?.version);
      if (!Number.isFinite(version)) {
        throw new Error("Mercado Livre nao retornou a versao atual de precos do item.");
      }

      const standardPrices = Array.isArray(pricesBefore?.prices) ? pricesBefore.prices : [];
      const standardNode =
        standardPrices.find((entry: any) => {
          const contexts = Array.isArray(entry?.conditions?.context_restrictions)
            ? entry.conditions.context_restrictions
            : [];
          return String(entry?.type ?? "").toLowerCase() === "standard" && contexts.length === 0;
        }) ??
        standardPrices.find((entry: any) => String(entry?.type ?? "").toLowerCase() === "standard") ??
        null;

      const standardAmount = Number(standardNode?.amount ?? item?.price ?? item?.base_price);
      if (!Number.isFinite(standardAmount) || standardAmount <= 0) {
        throw new Error("Preco standard invalido para consultar recomendacoes B2B.");
      }

      const recommendationWrite = await meliWrite(
        env,
        "POST",
        "/prices-per-quantity/v1/recommendations",
        {
          item_id: String(item.id),
          range_item_quantities: requestedQuantities,
          price: {
            standard_amount: standardAmount,
            currency: String(item?.currency_id ?? "BRL")
          }
        }
      );

      const recommendationData = recommendationWrite.data;
      const recommendations = Array.isArray(recommendationData?.recommendations)
        ? recommendationData.recommendations
        : [];

      if (recommendations.length === 0) {
        return textResult({
          acao: "bloqueado_sem_recomendacao",
          item_id: item.id,
          titulo: item.title ?? null,
          sku: sellerSku || null,
          custo_produto: Number(productCost.toFixed(2)),
          custo_fonte: costSource,
          quantidades_solicitadas: requestedQuantities,
          mensagem: "O Mercado Livre nao retornou recomendacoes B2B para este item. Nenhum preco foi alterado."
        });
      }

      const me = await meliGet(env, "/users/me");
      const siteId = String(me?.site_id || "MLB");
      const salePriceAmount = Number(
        recommendationData?.price?.sale_price_amount ??
        recommendationData?.price?.standard_amount ??
        standardAmount
      );

      const existingPxq = Array.isArray(pricesBefore?.price_per_quantity)
        ? pricesBefore.price_per_quantity
        : [];
      const existingByQuantity = new Map<number, any>();
      for (const row of existingPxq) {
        const quantity = Number(row?.conditions?.min_purchase_unit);
        if (Number.isFinite(quantity)) existingByQuantity.set(quantity, row);
      }

      const analyses: any[] = [];
      for (const recommendation of recommendations) {
        const quantity = Number(recommendation?.quantity);
        const recommendedPercentage = Number(recommendation?.discount?.percentage);
        const recommendedAmount = Number(recommendation?.amount);
        const incoherent = Boolean(recommendation?.is_incoherent_quantity);

        if (!Number.isInteger(quantity) || quantity < 2) continue;

        const percentageByAmount =
          Number.isFinite(recommendedAmount) && recommendedAmount > 0 && salePriceAmount > 0
            ? Math.ceil(
                (100 * (1 - Math.max(0, recommendedAmount - 0.01) / salePriceAmount)) * 100
              ) / 100
            : 0;

        const percentage =
          Number.isFinite(recommendedPercentage) && recommendedPercentage > 0
            ? Math.max(
                Number((Math.ceil(recommendedPercentage * 100) / 100 + 0.03).toFixed(2)),
                percentageByAmount
              )
            : null;

        if (!(percentage && percentage > 0)) {
          analyses.push({
            quantidade: quantity,
            seguro: false,
            motivo_bloqueio: "recomendacao_sem_percentual_valido"
          });
          continue;
        }

        const effectiveUnitPrice = Number(
          (salePriceAmount * (1 - percentage / 100)).toFixed(2)
        );

        const feeData = await meliGet(
          env,
          `/sites/${encodeURIComponent(siteId)}/listing_prices`,
          {
            price: String(effectiveUnitPrice),
            category_id: String(item?.category_id ?? ""),
            listing_type_id: String(item?.listing_type_id ?? "gold_special"),
            currency_id: String(item?.currency_id ?? "BRL"),
            logistic_type: String(item?.shipping?.logistic_type ?? "cross_docking"),
            shipping_mode: String(item?.shipping?.mode ?? "me2"),
            channel: "marketplace"
          }
        );

        const feeEntries = Array.isArray(feeData) ? feeData : feeData ? [feeData] : [];
        const feeSelected =
          feeEntries.find((entry: any) => entry?.listing_type_id === item?.listing_type_id) ??
          feeEntries[0] ??
          null;
        const saleFee = Number(feeSelected?.sale_fee_amount);

        const shippingTotal = Number(recommendation?.shipping?.cost);
        const shippingPerUnit =
          Number.isFinite(shippingTotal) && quantity > 0
            ? shippingTotal / quantity
            : NaN;

        const tax = effectiveUnitPrice * (Number(imposto_percentual ?? 11) / 100);
        const adsReserve = effectiveUnitPrice * (Number(ads_reserva_percentual ?? 0) / 100);
        const profit =
          effectiveUnitPrice -
          productCost -
          (Number.isFinite(saleFee) ? saleFee : 0) -
          (Number.isFinite(shippingPerUnit) ? shippingPerUnit : 0) -
          tax -
          adsReserve;
        const margin = effectiveUnitPrice > 0 ? (profit / effectiveUnitPrice) * 100 : -Infinity;

        const stockBlocked =
          Boolean(respeitar_estoque_atual) &&
          Number.isFinite(availableQuantity) &&
          availableQuantity > 0 &&
          quantity > availableQuantity;
        const missingShipping = !Number.isFinite(shippingPerUnit);
        const missingFee = !Number.isFinite(saleFee);
        const marginBlocked = !Number.isFinite(margin) || margin < Number(margem_minima_percentual ?? 10);

        const safe =
          !incoherent &&
          !stockBlocked &&
          !missingShipping &&
          !missingFee &&
          !marginBlocked;

        let blockReason: string | null = null;
        if (incoherent) blockReason = "quantidade_incoerente_no_Mercado_Livre";
        else if (stockBlocked) blockReason = "estoque_atual_insuficiente_para_a_faixa";
        else if (missingShipping) blockReason = "frete_recomendado_indisponivel";
        else if (missingFee) blockReason = "comissao_indisponivel";
        else if (marginBlocked) blockReason = "margem_abaixo_do_minimo";

        analyses.push({
          quantidade: quantity,
          percentual_recomendado: Number(recommendedPercentage.toFixed(6)),
          percentual_configurar: Number(percentage.toFixed(2)),
          preco_vigente_referencia: Number(salePriceAmount.toFixed(2)),
          preco_b2b_unitario: effectiveUnitPrice,
          custo_produto_unitario: Number(productCost.toFixed(2)),
          comissao_unitaria: Number.isFinite(saleFee) ? Number(saleFee.toFixed(2)) : null,
          frete_total_recomendado: Number.isFinite(shippingTotal) ? Number(shippingTotal.toFixed(2)) : null,
          frete_unitario_estimado: Number.isFinite(shippingPerUnit)
            ? Number(shippingPerUnit.toFixed(2))
            : null,
          imposto_unitario: Number(tax.toFixed(2)),
          reserva_ads_unitaria: Number(adsReserve.toFixed(2)),
          lucro_unitario_estimado: Number(profit.toFixed(2)),
          margem_estimada_percentual: Number.isFinite(margin)
            ? Number(margin.toFixed(2))
            : null,
          seguro: safe,
          motivo_bloqueio: blockReason
        });
      }

      const safeRows = analyses
        .filter((row: any) => row.seguro)
        .sort((a: any, b: any) => a.quantidade - b.quantidade);

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item_id: item.id,
        titulo: item.title ?? null,
        sku: sellerSku || null,
        estoque_atual: availableQuantity,
        custo_produto: Number(productCost.toFixed(2)),
        custo_fonte: costSource,
        preco_standard: Number(standardAmount.toFixed(2)),
        preco_vigente_referencia: Number(salePriceAmount.toFixed(2)),
        margem_minima_percentual: Number(margem_minima_percentual ?? 10),
        imposto_percentual: Number(imposto_percentual ?? 11),
        ads_reserva_percentual: Number(ads_reserva_percentual ?? 0),
        versao_precos: version,
        pxq_existente: existingPxq,
        analise_faixas: analyses,
        faixas_seguras: safeRows
      };

      if (!confirmar) return textResult(preview);

      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para configurar Preco para Negocios, informe um motivo com pelo menos 5 caracteres.");
      }

      if (safeRows.length === 0) {
        return textResult({
          ...preview,
          acao: "bloqueado_sem_faixa_segura",
          mensagem: "Nenhuma faixa preserva a margem minima. Nenhum preco B2B foi alterado."
        });
      }

      requireListingWritesEnabled(env);

      const pricePerQuantity = safeRows.map((row: any) => {
        const existing = existingByQuantity.get(Number(row.quantidade));
        return {
          ...(existing?.id ? { id: existing.id } : {}),
          type: "discount_percentage",
          percentage: Number(row.percentual_configurar),
          conditions: {
            context_restrictions: ["channel_marketplace", "user_type_business"],
            min_purchase_unit: Number(row.quantidade),
            eligible: true
          }
        };
      });

      const path =
        `/items/${encodeURIComponent(String(item.id))}/prices/price-per-quantity` +
        (remover_pxq_absoluto ? "?remove-absolute-pxq=true" : "");

      const write = await meliWrite(
        env,
        "POST",
        path,
        { price_per_quantity: pricePerQuantity },
        { "X-Version": String(version) }
      );

      const after = await meliGet(
        env,
        `/items/${encodeURIComponent(String(item.id))}/prices`,
        { display_version: "true" },
        { "show-all-prices": "true" }
      );

      const audit_id = await recordOperationAudit(env, "pricing:b2b:audit", {
        tipo: "b2b_price_per_quantity_percentage",
        item_id: item.id,
        sku: sellerSku || null,
        motivo: motivo.trim(),
        custo_produto: Number(productCost.toFixed(2)),
        custo_fonte: costSource,
        margem_minima_percentual: Number(margem_minima_percentual ?? 10),
        imposto_percentual: Number(imposto_percentual ?? 11),
        ads_reserva_percentual: Number(ads_reserva_percentual ?? 0),
        antes: existingPxq,
        solicitado: pricePerQuantity,
        analise_faixas: analyses,
        depois: after?.price_per_quantity ?? null,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        configurado: pricePerQuantity,
        pxq_depois: after?.price_per_quantity ?? null,
        versao_precos_depois: after?.version ?? null
      });
    }
  );

  server.registerTool(
    "simular_custo_venda",
    {
      description:
        "Consulta o calculador oficial listing_prices do Mercado Livre antes de publicar ou alterar um produto. Retorna sale_fee_amount, percentual de comissao, taxa fixa e custo efetivo da venda. Somente leitura.",
      inputSchema: {
        preco: z.number().positive().describe("Preco final de venda a ser simulado"),
        category_id: z.string().min(3).describe("Categoria Mercado Livre, por exemplo MLB428983"),
        listing_type_id: z
          .enum(["gold_special", "gold_pro", "free"])
          .describe("Tipo de anuncio: gold_special=Classico, gold_pro=Premium"),
        logistic_type: z
          .string()
          .min(1)
          .describe("Tipo logistico previsto, por exemplo fulfillment ou xd_drop_off"),
        shipping_mode: z
          .string()
          .min(1)
          .describe("Modo de envio previsto, normalmente me2 no Mercado Envios"),
        currency_id: z.string().min(3).optional().default("BRL"),
        billable_weight: z
          .number()
          .positive()
          .optional()
          .describe("Peso faturavel quando conhecido, para aumentar a precisao do custo"),
        channel: z
          .string()
          .min(1)
          .optional()
          .default("marketplace")
          .describe("Canal da venda; por padrao marketplace")
      }
    },
    async ({
      preco,
      category_id,
      listing_type_id,
      logistic_type,
      shipping_mode,
      currency_id,
      billable_weight,
      channel
    }) => {
      const me = await meliGet(env, "/users/me");
      const siteId = String(me?.site_id || "MLB");

      const data = await meliGet(env, `/sites/${encodeURIComponent(siteId)}/listing_prices`, {
        price: String(preco),
        category_id,
        listing_type_id,
        currency_id: currency_id || "BRL",
        logistic_type,
        shipping_mode,
        billable_weight:
          typeof billable_weight === "number" ? String(billable_weight) : undefined,
        channel: channel || "marketplace"
      });

      const entries = Array.isArray(data) ? data : data ? [data] : [];
      const selected =
        entries.find((entry: any) => entry?.listing_type_id === listing_type_id) ??
        entries[0] ??
        null;

      if (!selected) {
        throw new Error("O Mercado Livre nao retornou uma cotacao de custo para os parametros informados.");
      }

      const saleFeeAmount = Number(selected?.sale_fee_amount);
      const effectivePercentage =
        Number.isFinite(saleFeeAmount) && Number(preco) > 0
          ? Number(((saleFeeAmount / Number(preco)) * 100).toFixed(4))
          : null;

      return textResult({
        site_id: siteId,
        entrada: {
          preco,
          category_id,
          listing_type_id,
          logistic_type,
          shipping_mode,
          currency_id: currency_id || "BRL",
          billable_weight: billable_weight ?? null,
          channel: channel || "marketplace"
        },
        resultado: {
          listing_type_id: selected?.listing_type_id ?? listing_type_id,
          listing_type_name: selected?.listing_type_name ?? null,
          listing_exposure: selected?.listing_exposure ?? null,
          currency_id: selected?.currency_id ?? currency_id ?? "BRL",
          listing_fee_amount: selected?.listing_fee_amount ?? null,
          sale_fee_amount: selected?.sale_fee_amount ?? null,
          percentual_efetivo_total: effectivePercentage,
          percentage_fee: selected?.sale_fee_details?.percentage_fee ?? null,
          meli_percentage_fee: selected?.sale_fee_details?.meli_percentage_fee ?? null,
          fixed_fee: selected?.sale_fee_details?.fixed_fee ?? null,
          financing_add_on_fee: selected?.sale_fee_details?.financing_add_on_fee ?? null,
          gross_amount: selected?.sale_fee_details?.gross_amount ?? null,
          stop_time: selected?.stop_time ?? null
        },
        observacoes: [
          "O fixed_fee ja esta incluido em sale_fee_amount e nao deve ser somado novamente.",
          ...(billable_weight == null
            ? [
                "billable_weight nao foi informado. Se ele for relevante para a modalidade logistica, confirme o peso faturavel antes de considerar a precificacao definitiva."
              ]
            : [])
        ]
      });
    }
  );

  server.registerTool(
    "consultar_tendencias",
    {
      description:
        "Consulta as tendencias semanais de busca do Mercado Livre para o Brasil. Se o endpoint oficial /trends estiver temporariamente indisponivel, retorna um fallback de sinais de demanda usando busca e/ou mais vendidos, claramente identificado como fallback.",
      inputSchema: {
        category_id: z
          .string()
          .min(3)
          .optional()
          .describe("Categoria Mercado Livre, por exemplo MLB22664. Se omitida, consulta tendencias gerais do site."),
        termo: z
          .string()
          .min(1)
          .optional()
          .describe("Filtro local opcional. Quando /trends estiver indisponivel, tambem e usado para gerar sinais de busca do mercado.")
      }
    },
    async ({ category_id, termo }) => {
      const me = await meliGet(env, "/users/me");
      const siteId = String(me?.site_id || "MLB");
      const path = category_id
        ? `/trends/${encodeURIComponent(siteId)}/${encodeURIComponent(category_id)}`
        : `/trends/${encodeURIComponent(siteId)}`;

      try {
        const trends = await meliGet(env, path);
        const entries = Array.isArray(trends) ? trends : [];

        const normalized = entries.map((entry: any, index: number) => ({
          position: index + 1,
          grupo:
            index < 10
              ? "crescimento_mais_rapido"
              : index < 30
                ? "maior_volume_de_busca"
                : "tendencia_popular",
          keyword: entry?.keyword ?? null,
          url: entry?.url ?? null
        }));

        const filterTerm = termo?.trim().toLocaleLowerCase("pt-BR");
        const results = filterTerm
          ? normalized.filter((entry: any) =>
              String(entry.keyword || "").toLocaleLowerCase("pt-BR").includes(filterTerm)
            )
          : normalized;

        return textResult({
          site_id: siteId,
          category_id: category_id ?? null,
          fonte: "trends_api_oficial",
          fallback: false,
          atualizacao: "semanal",
          legenda_grupos: {
            posicoes_1_a_10: "crescimento_mais_rapido",
            posicoes_11_a_30: "maior_volume_de_busca",
            posicoes_31_a_50: "tendencia_popular"
          },
          total_recebido: normalized.length,
          total_retornado: results.length,
          results
        });
      } catch (error) {
        const trendsError = error instanceof Error ? error.message : String(error);
        if (!trendsError.includes("404")) throw error;

        const sinaisCatalogo: any[] = [];
        let catalogSearchError: string | null = null;
        const query = termo?.trim();

        let categoriaDetectada: any = null;
        let categoryDiscoveryError: string | null = null;
        let resolvedCategoryId = category_id ?? null;

        if (query && !resolvedCategoryId) {
          try {
            const predictions = await meliGet(
              env,
              `/sites/${encodeURIComponent(siteId)}/domain_discovery/search`,
              { q: query, limit: "1" }
            );
            const first = Array.isArray(predictions) ? predictions[0] : null;
            if (first) {
              categoriaDetectada = {
                category_id: first?.category_id ?? null,
                category_name: first?.category_name ?? null,
                domain_id: first?.domain_id ?? null,
                domain_name: first?.domain_name ?? null
              };
              resolvedCategoryId = first?.category_id ?? null;
            }
          } catch (discoveryFailure) {
            categoryDiscoveryError =
              discoveryFailure instanceof Error ? discoveryFailure.message : String(discoveryFailure);
          }
        }

        if (query) {
          try {
            const search = await meliGet(env, "/products/search", {
              status: "active",
              site_id: siteId,
              q: query
            });

            const rows = Array.isArray(search?.results) ? search.results : [];
            for (const [index, product] of rows.entries()) {
              sinaisCatalogo.push({
                position: index + 1,
                id: product?.id ?? null,
                name: product?.name ?? product?.title ?? null,
                domain_id: product?.domain_id ?? null,
                status: product?.status ?? null,
                listing_strategy: product?.settings?.listing_strategy ?? null
              });
            }
          } catch (searchFailure) {
            catalogSearchError =
              searchFailure instanceof Error ? searchFailure.message : String(searchFailure);
          }
        }

        const maisVendidos: any[] = [];
        let highlightsError: string | null = null;
        if (resolvedCategoryId) {
          try {
            const highlights = await meliGet(
              env,
              `/highlights/${encodeURIComponent(siteId)}/category/${encodeURIComponent(resolvedCategoryId)}`
            );
            const content = Array.isArray(highlights?.content) ? highlights.content : [];
            for (const [index, entry] of content.entries()) {
              maisVendidos.push({
                position: entry?.position ?? index + 1,
                id: entry?.id ?? null,
                type: entry?.type ?? null
              });
            }
          } catch (highlightsFailure) {
            highlightsError =
              highlightsFailure instanceof Error
                ? highlightsFailure.message
                : String(highlightsFailure);
          }
        }

        return textResult({
          site_id: siteId,
          category_id: category_id ?? null,
          categoria_detectada: categoriaDetectada,
          category_id_usada_no_fallback: resolvedCategoryId,
          fonte: "fallback_sinais_de_demanda",
          fallback: true,
          aviso:
            "O endpoint oficial /trends retornou 404. Estes dados sao sinais alternativos (catalogo relevante e mais vendidos) e NAO devem ser apresentados como o ranking oficial de tendencias.",
          erro_trends: trendsError,
          termo_consultado: query ?? null,
          sinais_catalogo: sinaisCatalogo,
          sinais_catalogo_error: catalogSearchError,
          category_discovery_error: categoryDiscoveryError,
          mais_vendidos_categoria: maisVendidos,
          mais_vendidos_error: highlightsError
        });
      }
    }
  );

  server.registerTool(
    "consultar_mais_vendidos_categoria",
    {
      description:
        "Consulta o ranking de ate 20 produtos ou anuncios mais vendidos de uma categoria do Mercado Livre. Pode detalhar os primeiros resultados para mostrar titulo/nome e dados uteis para comparar concorrentes.",
      inputSchema: {
        category_id: z.string().min(3).describe("Categoria Mercado Livre, por exemplo MLB22664"),
        limite_detalhes: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .default(10)
          .describe("Quantos resultados do ranking devem receber consulta de detalhes. Use 0 para retornar apenas o ranking.")
      }
    },
    async ({ category_id, limite_detalhes }) => {
      const me = await meliGet(env, "/users/me");
      const siteId = String(me?.site_id || "MLB");
      const highlights = await meliGet(
        env,
        `/highlights/${encodeURIComponent(siteId)}/category/${encodeURIComponent(category_id)}`
      );

      const content = Array.isArray(highlights?.content) ? highlights.content : [];
      const detailsLimit = Math.max(0, Math.min(20, Number(limite_detalhes ?? 10)));

      const results = await Promise.all(
        content.map(async (entry: any, index: number) => {
          const base = {
            id: entry?.id ?? null,
            position: entry?.position ?? index + 1,
            type: entry?.type ?? null
          };

          if (index >= detailsLimit || !entry?.id || !entry?.type) {
            return base;
          }

          try {
            if (entry.type === "ITEM") {
              const item = await meliGet(env, `/items/${encodeURIComponent(String(entry.id))}`);
              return {
                ...base,
                detalhe: {
                  id: item?.id ?? entry.id,
                  title: item?.title ?? null,
                  category_id: item?.category_id ?? null,
                  price: item?.price ?? null,
                  currency_id: item?.currency_id ?? null,
                  sold_quantity: item?.sold_quantity ?? null,
                  listing_type_id: item?.listing_type_id ?? null,
                  free_shipping: item?.shipping?.free_shipping ?? null,
                  permalink: item?.permalink ?? null,
                  catalog_product_id: item?.catalog_product_id ?? null,
                  user_product_id: item?.user_product_id ?? null
                }
              };
            }

            if (entry.type === "PRODUCT") {
              const product = await meliGet(env, `/products/${encodeURIComponent(String(entry.id))}`);
              return {
                ...base,
                detalhe: {
                  id: product?.id ?? entry.id,
                  name: product?.name ?? product?.title ?? null,
                  status: product?.status ?? null,
                  domain_id: product?.domain_id ?? null,
                  family_name: product?.family_name ?? null,
                  attributes: Array.isArray(product?.attributes)
                    ? product.attributes.map((attribute: any) => ({
                        id: attribute?.id ?? null,
                        name: attribute?.name ?? null,
                        value_name: attribute?.value_name ?? attribute?.values?.[0]?.name ?? null
                      }))
                    : []
                }
              };
            }

            if (entry.type === "USER_PRODUCT") {
              const userProduct = await meliGet(
                env,
                `/user-products/${encodeURIComponent(String(entry.id))}`
              );
              return {
                ...base,
                detalhe: {
                  id: userProduct?.id ?? entry.id,
                  name: userProduct?.name ?? null,
                  family_name: userProduct?.family_name ?? null,
                  family_id: userProduct?.family_id ?? null,
                  domain_id: userProduct?.domain_id ?? null,
                  user_id: userProduct?.user_id ?? null,
                  catalog_product_id: userProduct?.catalog_product_id ?? null,
                  attributes: Array.isArray(userProduct?.attributes)
                    ? userProduct.attributes.map((attribute: any) => ({
                        id: attribute?.id ?? null,
                        name: attribute?.name ?? null,
                        value_name: attribute?.value_name ?? attribute?.values?.[0]?.name ?? null
                      }))
                    : []
                }
              };
            }

            return base;
          } catch (error) {
            return {
              ...base,
              detalhe: null,
              erro_detalhe: error instanceof Error ? error.message : String(error)
            };
          }
        })
      );

      return textResult({
        site_id: siteId,
        category_id,
        query_data: highlights?.query_data ?? null,
        total: results.length,
        detalhes_solicitados: detailsLimit,
        results
      });
    }
  );


  server.registerTool(
    "consultar_ads_conta",
    {
      description:
        "Consulta, somente leitura, o anunciante Product Ads da Stop Kar e valida se a integracao do Mercado Ads esta autorizada.",
      inputSchema: {}
    },
    async () => {
      const advertiser = await getProductAdsAdvertiser(env);
      const storedToken = await loadToken(env);
      const tokenScopes = String(storedToken?.scope || "")
        .split(/\s+/)
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);

      let application: any = null;
      let applicationError: string | null = null;
      if (env.MELI_CLIENT_ID) {
        try {
          const app = await meliGet(env, `/applications/${encodeURIComponent(env.MELI_CLIENT_ID)}`);
          application = {
            id: app?.id ?? env.MELI_CLIENT_ID,
            site_id: app?.site_id ?? null,
            active: app?.active ?? null,
            sandbox_mode: app?.sandbox_mode ?? null,
            project_id: app?.project_id ?? null,
            certification_status: app?.certification_status ?? null,
            max_requests_per_hour: app?.max_requests_per_hour ?? null
          };
        } catch (error) {
          applicationError = error instanceof Error ? error.message : String(error);
        }
      }

      let grant: any = null;
      let grantError: string | null = null;
      if (storedToken?.user_id && env.MELI_CLIENT_ID) {
        try {
          const apps = await meliGet(
            env,
            `/users/${encodeURIComponent(String(storedToken.user_id))}/applications`
          );
          const rows = Array.isArray(apps) ? apps : [];
          const match = rows.find((entry: any) => String(entry?.app_id) === String(env.MELI_CLIENT_ID));
          grant = match
            ? {
                user_id: match?.user_id ?? storedToken.user_id,
                app_id: match?.app_id ?? env.MELI_CLIENT_ID,
                date_created: match?.date_created ?? null,
                scopes: Array.isArray(match?.scopes) ? match.scopes : []
              }
            : null;
        } catch (error) {
          grantError = error instanceof Error ? error.message : String(error);
        }
      }

      let trendsHealth: any = null;
      try {
        const trends = await meliGet(env, `/trends/${encodeURIComponent(advertiser.site_id)}`);
        trendsHealth = {
          ok: true,
          total: Array.isArray(trends) ? trends.length : null
        };
      } catch (error) {
        trendsHealth = {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        };
      }

      return textResult({
        product_id: "PADS",
        advertiser_id: advertiser.advertiser_id,
        site_id: advertiser.site_id,
        advertiser_name: advertiser.advertiser_name,
        modo: adsWritesEnabled(env) ? "leitura_e_escrita_controlada" : "somente_leitura",
        escrita_ads_habilitada: adsWritesEnabled(env),
        oauth_scope: storedToken?.scope ?? null,
        oauth_tem_read: tokenScopes.includes("read"),
        oauth_tem_write: tokenScopes.includes("write"),
        oauth_tem_offline_access: tokenScopes.includes("offline_access"),
        oauth_user_id: storedToken?.user_id ?? null,
        diagnostico_write:
          tokenScopes.includes("write")
            ? "Token atual possui scope write."
            : "Token atual NAO possui scope write; reautorize a conta apos salvar as permissoes do aplicativo.",
        application,
        application_error: applicationError,
        grant,
        grant_error: grantError,
        trends_health: trendsHealth
      });
    }
  );

  server.registerTool(
    "consultar_ads_campanhas",
    {
      description:
        "Consulta campanhas Product Ads da Stop Kar com metricas de desempenho. Somente leitura. Retorna investimento, impressoes, cliques, CTR, CPC, ACOS, ROAS, vendas atribuidas, vendas organicas e outras metricas oficiais do Mercado Ads.",
      inputSchema: {
        data_inicial: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data inicial YYYY-MM-DD. As metricas do Mercado Ads aceitam janela recente de ate 90 dias."),
        data_final: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data final YYYY-MM-DD."),
        status: z
          .enum(["active", "paused"])
          .optional()
          .describe("Filtra campanhas ativas ou pausadas."),
        limite: z.number().int().min(1).max(100).optional().default(50),
        offset: z.number().int().min(0).optional().default(0)
      }
    },
    async ({ data_inicial, data_final, status, limite, offset }) => {
      const advertiser = await getProductAdsAdvertiser(env);
      const data = await meliGet(
        env,
        `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
          String(advertiser.advertiser_id)
        )}/product_ads/campaigns/search`,
        {
          limit: String(limite ?? 50),
          offset: String(offset ?? 0),
          date_from: data_inicial,
          date_to: data_final,
          metrics: ADS_CAMPAIGN_METRICS,
          metrics_summary: "true",
          "filters[status]": status,
          "filters[channel]": "marketplace"
        },
        { "api-version": "2" }
      );

      return textResult({
        advertiser: {
          advertiser_id: advertiser.advertiser_id,
          site_id: advertiser.site_id,
          advertiser_name: advertiser.advertiser_name
        },
        periodo: {
          data_inicial,
          data_final
        },
        paging: data?.paging ?? null,
        metrics_summary: data?.metrics_summary ?? null,
        results: Array.isArray(data?.results) ? data.results : []
      });
    }
  );

  server.registerTool(
    "consultar_ads_competitividade",
    {
      description:
        "Consulta SOMENTE LEITURA das impressoes ganhas, perdidas por orcamento e perdidas por classificacao de uma campanha Mercado Ads Product Ads. Confere disponibilidade da API oficial e nao interpreta ausencia de dados como zero.",
      inputSchema: {
        campaign_id: z.union([z.string().min(1), z.number().int().positive()]),
        data_inicial: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        data_final: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
      }
    },
    async ({ campaign_id, data_inicial, data_final }) => {
      if (data_inicial > data_final) throw new Error("Periodo invalido: data inicial maior que final.");
      const advertiser = await getProductAdsAdvertiser(env);
      const fields = [
        "impression_share",
        "top_impression_share",
        "lost_impression_share_by_budget",
        "lost_impression_share_by_ad_rank",
        "acos_benchmark"
      ];
      const data = await meliGet(
        env,
        `/advertising/${encodeURIComponent(advertiser.site_id)}/product_ads/campaigns/${encodeURIComponent(String(campaign_id))}`,
        {
          date_from: data_inicial,
          date_to: data_final,
          metrics: fields.join(",")
        },
        { "api-version": "2" }
      );
      const metrics = data?.metrics ?? {};
      const value = (field: string) =>
        typeof metrics[field] === "number" ? metrics[field] : null;
      return textResult({
        campaign_id: data?.id ?? campaign_id,
        campanha: data?.name ?? null,
        periodo: { data_inicial, data_final },
        fonte: "Mercado Livre Product Ads API v2 - detalhes da campanha",
        impression_share: value("impression_share"),
        top_impression_share: value("top_impression_share"),
        lost_impression_share_by_budget: value("lost_impression_share_by_budget"),
        lost_impression_share_by_ad_rank: value("lost_impression_share_by_ad_rank"),
        acos_benchmark: value("acos_benchmark"),
        nota: "Valores em percentual conforme API; null significa indisponivel, nao zero. Avalie ROAS e margem antes de ampliar publicidade."
      });
    }
  );

  server.registerTool(
    "consultar_ads_diagnostico_campanhas",
    {
      description:
        "Auditoria somente leitura de todas as campanhas Product Ads, incluindo ROAS, ACOS, CPC, CTR, CVR, vendas, participacao de impressoes e perdas por classificacao/orcamento. Nao altera publicidade nem confunde SOV com impression_share. Dados ausentes ficam null.",
      inputSchema: {
        data_inicial: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        data_final: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        limite: z.number().int().min(1).max(30).optional().default(20),
        roas_minimo: z.number().positive().optional().default(8)
      }
    },
    async ({ data_inicial, data_final, limite, roas_minimo }) => {
      if (data_inicial > data_final) throw new Error("Periodo invalido.");
      const advertiser = await getProductAdsAdvertiser(env);
      const search = await meliGet(
        env,
        `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
          String(advertiser.advertiser_id)
        )}/product_ads/campaigns/search`,
        {
          limit: String(limite),
          date_from: data_inicial,
          date_to: data_final,
          metrics: ADS_CAMPAIGN_METRICS,
          "filters[channel]": "marketplace"
        },
        { "api-version": "2" }
      );
      const campaigns = Array.isArray(search?.results) ? search.results : [];
      const competitionFields = [
        "impression_share",
        "top_impression_share",
        "lost_impression_share_by_budget",
        "lost_impression_share_by_ad_rank",
        "acos_benchmark"
      ];
      const audited = await Promise.all(campaigns.map(async (campaign: any) => {
        let detail: any = null;
        let competition_error: string | null = null;
        try {
          detail = await meliGet(
            env,
            `/advertising/${encodeURIComponent(advertiser.site_id)}/product_ads/campaigns/${encodeURIComponent(String(campaign.id))}`,
            {
              date_from: data_inicial,
              date_to: data_final,
              metrics: competitionFields.join(",")
            },
            { "api-version": "2" }
          );
        } catch (error) {
          competition_error = error instanceof Error ? error.message : String(error);
        }
        const metrics = campaign.metrics ?? {};
        const competitive = detail?.metrics ?? {};
        const numberOrNull = (value: unknown): number | null =>
          typeof value === "number" && Number.isFinite(value) ? value : null;
        const cost = numberOrNull(metrics.cost);
        const revenue = numberOrNull(metrics.total_amount);
        const roas = numberOrNull(metrics.roas);
        const rankLoss = numberOrNull(competitive.lost_impression_share_by_ad_rank);
        const budgetLoss = numberOrNull(competitive.lost_impression_share_by_budget);
        return {
          id: campaign.id,
          nome: campaign.name,
          status: campaign.status,
          orcamento: campaign.budget ?? null,
          roas_objetivo: campaign.roas_target ?? null,
          gasto: cost,
          vendas_atribuidas: revenue,
          roas,
          acos: numberOrNull(metrics.acos),
          cpc: numberOrNull(metrics.cpc),
          ctr: numberOrNull(metrics.ctr),
          cvr: numberOrNull(metrics.cvr),
          clicks: numberOrNull(metrics.clicks),
          impressions: numberOrNull(metrics.prints),
          organic_revenue: numberOrNull(metrics.organic_units_amount),
          impression_share: numberOrNull(competitive.impression_share),
          top_impression_share: numberOrNull(competitive.top_impression_share),
          lost_impression_share_by_budget: budgetLoss,
          lost_impression_share_by_ad_rank: rankLoss,
          acos_benchmark: numberOrNull(competitive.acos_benchmark),
          alertas: [
            ...(cost !== null && cost > 15 && revenue === 0 ? ["gasto_sem_venda"] : []),
            ...(cost !== null && cost > 0 && roas !== null && roas < roas_minimo ? ["roas_abaixo_meta"] : []),
            ...(rankLoss !== null && rankLoss >= 50 ? ["perda_classificacao_alta"] : []),
            ...(budgetLoss !== null && budgetLoss >= 20 ? ["perda_orcamento_alta"] : [])
          ],
          competition_error
        };
      }));
      return textResult({
        fonte: "Mercado Livre Product Ads API v2",
        periodo: { data_inicial, data_final },
        somente_leitura: true,
        aviso: "Amostra limitada a primeiras campanhas; classificar nao significa aumentar orcamento. Nao somar vendas organicas com atribuidas e nao interpretar null como zero.",
        total_encontrado: search?.paging?.total ?? null,
        total_analisado: audited.length,
        resultados: audited
      });
    }
  );

  server.registerTool(
    "consultar_ads_anuncios",
    {
      description:
        "Consulta Ad Groups/anuncios Product Ads da Stop Kar com metricas por produto. Somente leitura. Inclui investimento, cliques, impressoes, CTR, CPC, ACOS, TACOS, CVR, ROAS, vendas atribuidas e organicas.",
      inputSchema: {
        data_inicial: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data inicial YYYY-MM-DD."),
        data_final: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data final YYYY-MM-DD."),
        campaign_id: z
          .union([z.string().min(1), z.number().int().positive()])
          .optional()
          .describe("ID opcional de uma campanha Product Ads."),
        status: z
          .enum(["active", "paused"])
          .optional()
          .describe("Filtra Ad Groups ativos ou pausados."),
        limite: z.number().int().min(1).max(200).optional().default(50),
        offset: z.number().int().min(0).optional().default(0),
        ordenar_por: z
          .enum(["cost", "clicks", "prints", "total_amount", "roas", "acos", "tacos"])
          .optional()
          .default("cost")
      }
    },
    async ({ data_inicial, data_final, campaign_id, status, limite, offset, ordenar_por }) => {
      const advertiser = await getProductAdsAdvertiser(env);
      const data = await meliGet(
        env,
        `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
          String(advertiser.advertiser_id)
        )}/product_ads/ad_groups/search`,
        {
          date_from: data_inicial,
          date_to: data_final,
          limit: String(limite ?? 50),
          offset: String(offset ?? 0),
          sort: "desc",
          sort_by: ordenar_por || "cost",
          metrics: ADS_AD_GROUP_METRICS,
          metrics_summary: "true",
          "filters[campaigns]": campaign_id !== undefined ? String(campaign_id) : undefined,
          "filters[statuses]": status,
          "filters[channel]": "marketplace",
          sll: "false"
        },
        { "api-version": "2" }
      );

      return textResult({
        advertiser: {
          advertiser_id: advertiser.advertiser_id,
          site_id: advertiser.site_id,
          advertiser_name: advertiser.advertiser_name
        },
        periodo: {
          data_inicial,
          data_final
        },
        paging: data?.paging ?? null,
        metrics_summary: data?.metrics_summary ?? null,
        results: Array.isArray(data?.results) ? data.results : []
      });
    }
  );

  server.registerTool(
    "consultar_ads_anuncio",
    {
      description:
        "Consulta as metricas Product Ads de um anuncio especifico pelo codigo MLB. Somente leitura. Mapeia o item para o Ad Group atual e retorna investimento, vendas atribuidas, TACOS, ACOS, ROAS, cliques, impressoes, CTR, CPC e CVR.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio, por exemplo MLB1234567890"),
        data_inicial: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data inicial YYYY-MM-DD."),
        data_final: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Data final YYYY-MM-DD.")
      }
    },
    async ({ item_id, data_inicial, data_final }) => {
      const advertiser = await getProductAdsAdvertiser(env);
      const adGroups = await meliGet(
        env,
        `/advertising/${encodeURIComponent(advertiser.site_id)}/advertisers/${encodeURIComponent(
          String(advertiser.advertiser_id)
        )}/product_ads/ad_groups/search`,
        {
          "filters[item_ids]": item_id,
          limit: "50"
        },
        { "api-version": "2" }
      );

      const groups = Array.isArray(adGroups?.results) ? adGroups.results : [];
      const results = await Promise.all(
        groups.map(async (group: any) => {
          const metrics = await meliGet(
            env,
            `/advertising/${encodeURIComponent(advertiser.site_id)}/product_ads/ad_groups/${encodeURIComponent(
              String(group?.id)
            )}/ads`,
            {
              date_from: data_inicial,
              date_to: data_final,
              metrics: ADS_AD_GROUP_METRICS.toLowerCase()
            },
            { "api-version": "2" }
          );

          return {
            ad_group: {
              id: group?.id ?? null,
              ad_group_external_id: group?.ad_group_external_id ?? null,
              status: group?.status ?? null,
              campaign_id: group?.campaign_id ?? null,
              advertiser_id: group?.advertiser_id ?? null,
              ad_group_type: group?.ad_group_type ?? null
            },
            metrics
          };
        })
      );

      return textResult({
        item_id,
        periodo: {
          data_inicial,
          data_final
        },
        advertiser: {
          advertiser_id: advertiser.advertiser_id,
          site_id: advertiser.site_id,
          advertiser_name: advertiser.advertiser_name
        },
        ad_groups_encontrados: groups.length,
        results
      });
    }
  );


  server.registerTool(
    "atualizar_ads_campanha",
    {
      description:
        "Pre-visualiza ou altera com protecoes uma campanha Product Ads. Por padrao apenas simula; para gravar, confirmar=true, motivo e ADS_WRITES_ENABLED=true sao obrigatorios.",
      inputSchema: {
        campaign_id: z.union([z.string().min(1), z.number().int().positive()]),
        status: z.enum(["active", "paused"]).optional(),
        budget: z.number().positive().optional(),
        roas_target: z.number().positive().optional(),
        name: z.string().min(1).max(100).optional(),
        confirmar: z.boolean().optional().default(false),
        permitir_campanha_nova: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ campaign_id, status, budget, roas_target, name, confirmar, permitir_campanha_nova, motivo }) => {
      const advertiser = await getProductAdsAdvertiser(env);
      const current = await getProductAdsCampaign(env, advertiser, campaign_id);
      if (!current) {
        throw new Error(`Campanha Product Ads ${String(campaign_id)} nao encontrada.`);
      }

      const requested: Record<string, unknown> = {};
      if (status !== undefined && status !== current.status) requested.status = status;
      if (budget !== undefined && Number(budget) !== Number(current.budget)) requested.budget = Number(budget);
      if (roas_target !== undefined && Number(roas_target) !== Number(current.roas_target)) {
        requested.roas_target = Number(roas_target);
      }
      if (name !== undefined && name !== current.name) requested.name = name;

      if (Object.keys(requested).length === 0) {
        return textResult({
          acao: "nenhuma_alteracao",
          campaign_id: current.id,
          campanha: current
        });
      }

      const ageHours = campaignAgeHours(current);
      const currentBudget = Number(current.budget);
      const nextBudget = requested.budget !== undefined ? Number(requested.budget) : null;
      const currentRoas = Number(current.roas_target);
      const nextRoas = requested.roas_target !== undefined ? Number(requested.roas_target) : null;

      const alertas: string[] = [];
      if (ageHours !== null && ageHours < 24) {
        alertas.push("Campanha com menos de 24 horas; a atribuicao pode estar atrasada.");
      }

      if (
        nextBudget !== null &&
        Number.isFinite(currentBudget) &&
        currentBudget > 0 &&
        Math.abs(nextBudget - currentBudget) / currentBudget > 0.25
      ) {
        throw new Error("Protecao Stop Kar: altere o budget em etapas de no maximo 25% por operacao.");
      }

      if (
        nextRoas !== null &&
        Number.isFinite(currentRoas) &&
        currentRoas > 0 &&
        Math.abs(nextRoas - currentRoas) / currentRoas > 0.25
      ) {
        throw new Error("Protecao Stop Kar: altere o ROAS objetivo em etapas de no maximo 25% por operacao.");
      }

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        campaign_id: current.id,
        nome: current.name,
        idade_horas: ageHours === null ? null : Number(ageHours.toFixed(2)),
        antes: {
          status: current.status,
          budget: current.budget,
          roas_target: current.roas_target,
          strategy: current.strategy
        },
        solicitado: requested,
        alertas
      };

      if (!confirmar) return textResult(preview);

      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para gravar uma alteracao de Ads, informe um motivo objetivo com pelo menos 5 caracteres.");
      }
      if (ageHours !== null && ageHours < 24 && !permitir_campanha_nova) {
        throw new Error(
          "Protecao Stop Kar: campanha com menos de 24 horas. Reenvie com permitir_campanha_nova=true somente se a mudanca for realmente intencional."
        );
      }

      requireAdsWritesEnabled(env);

      const path = `/marketplace/advertising/${encodeURIComponent(
        advertiser.site_id
      )}/product_ads/campaigns/${encodeURIComponent(String(current.id))}`;
      const write = await meliWrite(env, "PUT", path, requested, { "api-version": "2" });
      const after = await getProductAdsCampaign(env, advertiser, current.id);
      const audit_id = await recordAdsAudit(env, {
        tipo: "campaign_update",
        campaign_id: current.id,
        motivo: motivo.trim(),
        antes: current,
        solicitado: requested,
        depois: after,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        resposta_api: write.data,
        depois: after
      });
    }
  );

  server.registerTool(
    "atualizar_ads_anuncio",
    {
      description:
        "Pre-visualiza ou altera o Ad Group correspondente a um MLB: ativa/pausa ou move entre campanhas. Por padrao apenas simula e nunca grava sem confirmar=true.",
      inputSchema: {
        item_id: z.string().min(3).describe("Codigo MLB do anuncio."),
        status: z.enum(["active", "paused"]).optional(),
        campaign_id: z.union([z.string().min(1), z.number().int().positive()]).optional(),
        confirmar: z.boolean().optional().default(false),
        permitir_campanha_nova: z.boolean().optional().default(false),
        motivo: z.string().max(300).optional()
      }
    },
    async ({ item_id, status, campaign_id, confirmar, permitir_campanha_nova, motivo }) => {
      const advertiser = await getProductAdsAdvertiser(env);
      const groups = await getProductAdsAdGroupsForItem(env, advertiser, item_id);

      if (groups.length === 0) {
        throw new Error("Nenhum Ad Group Product Ads foi encontrado para esse MLB.");
      }
      if (groups.length !== 1) {
        return textResult({
          acao: "bloqueado_por_ambiguidade",
          item_id,
          mensagem:
            "Mais de um Ad Group foi encontrado. Nenhuma alteracao foi feita para evitar atingir a familia/variante errada.",
          ad_groups: groups.map((group: any) => ({
            id: group?.id ?? null,
            campaign_id: group?.campaign_id ?? null,
            status: group?.status ?? null,
            ad_group_type: group?.ad_group_type ?? null,
            ad_group_external_id: group?.ad_group_external_id ?? null
          }))
        });
      }

      const current = groups[0];
      const requested: Record<string, unknown> = {};
      if (status !== undefined && String(status).toLowerCase() !== String(current?.status || "").toLowerCase()) {
        requested.status = status;
      }
      if (campaign_id !== undefined && String(campaign_id) !== String(current?.campaign_id)) {
        requested.campaign_id = Number(campaign_id);
      }

      if (Object.keys(requested).length === 0) {
        return textResult({
          acao: "nenhuma_alteracao",
          item_id,
          ad_group_id: current?.id ?? null,
          ad_group: current
        });
      }

      let targetCampaign: any = null;
      let targetAgeHours: number | null = null;
      if (requested.campaign_id !== undefined) {
        targetCampaign = await getProductAdsCampaign(env, advertiser, Number(requested.campaign_id));
        if (!targetCampaign) {
          throw new Error("Campanha de destino nao encontrada.");
        }
        targetAgeHours = campaignAgeHours(targetCampaign);
      }

      const preview = {
        acao: confirmar ? "gravar" : "simulacao",
        item_id,
        ad_group_id: current?.id ?? null,
        antes: {
          status: current?.status ?? null,
          campaign_id: current?.campaign_id ?? null,
          ad_group_type: current?.ad_group_type ?? null,
          ad_group_external_id: current?.ad_group_external_id ?? null
        },
        solicitado: requested,
        campanha_destino: targetCampaign
          ? {
              id: targetCampaign.id,
              name: targetCampaign.name,
              status: targetCampaign.status,
              idade_horas:
                targetAgeHours === null ? null : Number(targetAgeHours.toFixed(2))
            }
          : null
      };

      if (!confirmar) return textResult(preview);

      if (!motivo || motivo.trim().length < 5) {
        throw new Error("Para gravar uma alteracao de Ads, informe um motivo objetivo com pelo menos 5 caracteres.");
      }
      if (targetAgeHours !== null && targetAgeHours < 24 && !permitir_campanha_nova) {
        throw new Error(
          "Protecao Stop Kar: a campanha de destino tem menos de 24 horas. Reenvie com permitir_campanha_nova=true somente se a mudanca for realmente intencional."
        );
      }

      requireAdsWritesEnabled(env);

      const path = `/marketplace/advertising/${encodeURIComponent(
        advertiser.site_id
      )}/product_ads/ad_groups/${encodeURIComponent(String(current.id))}`;
      const write = await meliWrite(env, "PUT", path, requested, { "api-version": "2" });
      const afterGroups = await getProductAdsAdGroupsForItem(env, advertiser, item_id);
      const after =
        afterGroups.find((group: any) => String(group?.id) === String(current?.id)) ?? afterGroups[0] ?? null;
      const audit_id = await recordAdsAudit(env, {
        tipo: "ad_group_update",
        item_id,
        ad_group_id: current?.id ?? null,
        motivo: motivo.trim(),
        antes: current,
        solicitado: requested,
        depois: after,
        endpoint: write.path_used
      });

      return textResult({
        ...preview,
        acao: "gravado",
        audit_id,
        endpoint_utilizado: write.path_used,
        resposta_api: write.data,
        depois: after
      });
    }
  );

  server.registerTool(
    "consultar_ads_auditoria",
    {
      description:
        "Lista as alteracoes de Product Ads gravadas pela integracao Stop Kar nos ultimos 180 dias.",
      inputSchema: {
        limite: z.number().int().min(1).max(50).optional().default(20)
      }
    },
    async ({ limite }) => {
      if (!env.MELI_TOKENS) {
        throw new Error("KV MELI_TOKENS nao configurado.");
      }
      const listed = await env.MELI_TOKENS.list({ prefix: "ads:audit:", limit: Number(limite ?? 20) });
      const ordered = [...listed.keys].sort((a, b) => b.name.localeCompare(a.name));
      const results = (
        await Promise.all(
          ordered.map(async (entry) => {
            const value = await env.MELI_TOKENS!.get(entry.name, "json");
            return value;
          })
        )
      ).filter(Boolean);

      return textResult({
        escrita_ads_habilitada: adsWritesEnabled(env),
        total_retornado: results.length,
        results
      });
    }
  );

  return server;
}


type TrayStoredToken = {
  access_token: string;
  refresh_token: string;
  date_expiration_access_token?: string;
  date_expiration_refresh_token?: string;
  date_activated?: string;
  api_host: string;
  store_id: string;
};

const TRAY_INSTALL_PREFIX = "tray:install:";
const TRAY_TOKEN_PREFIX = "tray:oauth:tokens:";

function requireTrayConfig(env: Env) {
  if (!env.TRAY_CONSUMER_KEY || !env.TRAY_CONSUMER_SECRET) {
    throw new Error("Credenciais da Tray ainda nao configuradas na Cloudflare.");
  }
  if (!env.MELI_TOKENS) {
    throw new Error("Binding MELI_TOKENS nao configurado para armazenar tokens da Tray.");
  }

  return {
    consumerKey: env.TRAY_CONSUMER_KEY,
    consumerSecret: env.TRAY_CONSUMER_SECRET,
    tokens: env.MELI_TOKENS
  };
}

function normalizeHttpsUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} invalida.`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} deve usar HTTPS.`);
  }
  return parsed;
}

async function handleTrayInstall(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { consumerKey, tokens } = requireTrayConfig(env);

  const store = url.searchParams.get("store");
  const storeHostRaw = url.searchParams.get("url");

  if (!store || !storeHostRaw) {
    return html(
      "Instalacao Tray sem os parametros esperados. Volte para a loja de aplicativos e clique em Instalar aplicativo novamente.",
      400,
      "Stop Kar - Tray"
    );
  }

  const storeHost = normalizeHttpsUrl(storeHostRaw, "URL da loja");
  await tokens.put(
    `${TRAY_INSTALL_PREFIX}${store}`,
    JSON.stringify({
      store,
      store_host: storeHost.origin,
      created_at: Date.now()
    }),
    { expirationTtl: 1800 }
  );

  const callbackUrl = new URL("/tray/callback/auth/", url.origin);
  const authorizeUrl = new URL("/auth.php", storeHost.origin);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("consumer_key", consumerKey);
  authorizeUrl.searchParams.set("callback", callbackUrl.toString());

  const safeAuthorizeUrl = authorizeUrl.toString().replace(/&/g, "&amp;");

  return new Response(
    `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Stop Kar - Tray</title>
</head>
<body style="font-family:Arial,sans-serif;max-width:680px;margin:60px auto;padding:24px">
  <h1>Stop Kar Integração API</h1>
  <p>A instalação foi iniciada. Clique no botão abaixo para autorizar o acesso desta integração à loja Tray.</p>
  <p><a href="${safeAuthorizeUrl}" style="display:inline-block;background:#0b6efd;color:white;text-decoration:none;padding:12px 18px;border-radius:6px">Autorizar integração</a></p>
</body>
</html>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

async function handleTrayAuthCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { consumerKey, consumerSecret, tokens } = requireTrayConfig(env);

  const code = url.searchParams.get("code");
  const store = url.searchParams.get("store");
  const apiAddressRaw = url.searchParams.get("api_address");

  if (!code || !store || !apiAddressRaw) {
    return html(
      "Callback da Tray sem code, store ou api_address. Reinicie a instalação pelo painel da Tray.",
      400,
      "Stop Kar - Tray"
    );
  }

  const installation = (await tokens.get(
    `${TRAY_INSTALL_PREFIX}${store}`,
    "json"
  )) as { store?: string; store_host?: string; created_at?: number } | null;

  if (!installation?.store_host) {
    return html(
      "Sessao de instalacao da Tray ausente ou expirada. Volte ao painel da Tray e instale o aplicativo novamente.",
      400,
      "Stop Kar - Tray"
    );
  }

  const apiAddress = normalizeHttpsUrl(apiAddressRaw, "api_address");
  const expectedStoreHost = normalizeHttpsUrl(installation.store_host, "URL da loja armazenada");

  if (apiAddress.origin !== expectedStoreHost.origin) {
    return html(
      "O endereco da API recebido nao corresponde a loja que iniciou a instalacao.",
      400,
      "Stop Kar - Tray"
    );
  }

  const authUrl = new URL("/web_api/auth", apiAddress.origin);
  const body = new URLSearchParams({
    consumer_key: consumerKey,
    consumer_secret: consumerSecret,
    code
  });

  const response = await fetch(authUrl.toString(), {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const raw = await response.text();
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }

  if (!response.ok || !data?.access_token || !data?.refresh_token) {
    const message =
      data && typeof data === "object"
        ? data.message || data.error || JSON.stringify(data)
        : String(data || "resposta vazia");
    return html(
      `Falha ao gerar tokens da Tray (HTTP ${response.status}): ${message}`,
      502,
      "Stop Kar - Tray"
    );
  }

  const stored: TrayStoredToken = {
    access_token: String(data.access_token),
    refresh_token: String(data.refresh_token),
    date_expiration_access_token: data.date_expiration_access_token,
    date_expiration_refresh_token: data.date_expiration_refresh_token,
    date_activated: data.date_activated,
    api_host: String(data.api_host || apiAddress.toString().replace(/\/$/, "")),
    store_id: String(data.store_id || store)
  };

  await tokens.put(`${TRAY_TOKEN_PREFIX}${stored.store_id}`, JSON.stringify(stored));
  await tokens.put("tray:oauth:latest_store", stored.store_id);
  await tokens.delete(`${TRAY_INSTALL_PREFIX}${store}`);

  return html(
    `Tray conectada com sucesso para a loja ${stored.store_id}. Os tokens foram armazenados com seguranca na Cloudflare. Voce pode fechar esta aba.`,
    200,
    "Stop Kar - Tray"
  );
}


async function loadLatestTrayToken(env: Env): Promise<TrayStoredToken> {
  const { tokens } = requireTrayConfig(env);
  const storeId = await tokens.get("tray:oauth:latest_store");
  if (!storeId) {
    throw new Error("Tray ainda nao conectada. Instale e autorize o aplicativo na loja Tray.");
  }

  const stored = (await tokens.get(
    `${TRAY_TOKEN_PREFIX}${storeId}`,
    "json"
  )) as TrayStoredToken | null;

  if (!stored?.access_token || !stored?.refresh_token || !stored?.api_host) {
    throw new Error("Tokens da Tray nao encontrados ou incompletos. Reautorize o aplicativo.");
  }

  return stored;
}

async function saveTrayTokenResponse(
  env: Env,
  current: TrayStoredToken,
  data: any
): Promise<TrayStoredToken> {
  const { tokens } = requireTrayConfig(env);

  if (!data?.access_token || !data?.refresh_token) {
    throw new Error("Resposta de renovacao da Tray nao trouxe access_token/refresh_token.");
  }

  const stored: TrayStoredToken = {
    access_token: String(data.access_token),
    refresh_token: String(data.refresh_token),
    date_expiration_access_token: data.date_expiration_access_token,
    date_expiration_refresh_token: data.date_expiration_refresh_token,
    date_activated: data.date_activated,
    api_host: String(data.api_host || current.api_host),
    store_id: String(data.store_id || current.store_id)
  };

  await tokens.put(`${TRAY_TOKEN_PREFIX}${stored.store_id}`, JSON.stringify(stored));
  await tokens.put("tray:oauth:latest_store", stored.store_id);
  return stored;
}

async function refreshTrayToken(env: Env, current: TrayStoredToken): Promise<TrayStoredToken> {
  const apiHost = normalizeHttpsUrl(current.api_host, "api_host da Tray");
  const authUrl = new URL("auth", apiHost.toString().endsWith("/") ? apiHost.toString() : `${apiHost.toString()}/`);
  authUrl.searchParams.set("refresh_token", current.refresh_token);

  const response = await fetch(authUrl.toString(), {
    method: "GET",
    headers: { Accept: "application/json" }
  });

  const raw = await response.text();
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }

  if (!response.ok) {
    const message =
      data && typeof data === "object"
        ? data.message || data.error || JSON.stringify(data)
        : String(data || "resposta vazia");
    throw new Error(`Falha ao renovar token da Tray (HTTP ${response.status}): ${message}`);
  }

  return saveTrayTokenResponse(env, current, data);
}

async function trayGet(
  env: Env,
  path: string,
  query: Record<string, string | undefined> = {}
): Promise<any> {
  let token = await loadLatestTrayToken(env);

  const requestOnce = async (current: TrayStoredToken) => {
    const base = normalizeHttpsUrl(current.api_host, "api_host da Tray");
    const url = new URL(
      path.replace(/^\//, ""),
      base.toString().endsWith("/") ? base.toString() : `${base.toString()}/`
    );
    url.searchParams.set("access_token", current.access_token);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, value);
    }

    return fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" }
    });
  };

  let response = await requestOnce(token);
  if (response.status === 401) {
    token = await refreshTrayToken(env, token);
    response = await requestOnce(token);
  }

  const raw = await response.text();
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }

  if (!response.ok) {
    const message =
      data && typeof data === "object"
        ? data.message || data.name || data.error || JSON.stringify(data)
        : String(data || "resposta vazia");
    throw new Error(`Tray API ${response.status}: ${message}`);
  }

  return data;
}


async function trayPutProductFields(env: Env, id: string, fields: { price: number }): Promise<any> {
  let token = await loadLatestTrayToken(env);
  const once = async (current: TrayStoredToken) => {
    const base = normalizeHttpsUrl(current.api_host, "api_host da Tray");
    const url = new URL("products/" + encodeURIComponent(id), base.toString().endsWith("/") ? base.toString() : base.toString() + "/");
    url.searchParams.set("access_token", current.access_token);
    return fetch(url.toString(), {
      method: "PUT",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ Product: fields })
    });
  };
  let response = await once(token);
  if (response.status === 401) {
    token = await refreshTrayToken(env, token);
    response = await once(token);
  }
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok || (data && Number(data.code) >= 400)) {
    throw new Error("Tray recusou alteracao de preco (HTTP " + response.status + "): " + String(data?.message ?? data?.error ?? "falha"));
  }
  return data;
}

async function trayPutProductMeasurements(
  env: Env,
  id: string,
  dims: { length: number; width: number; height: number; weight: number }
): Promise<any> {
  let token = await loadLatestTrayToken(env);
  const requestOnce = async (current: TrayStoredToken) => {
    const base = normalizeHttpsUrl(current.api_host, "api_host da Tray");
    const url = new URL("products/" + encodeURIComponent(id), base.toString().endsWith("/") ? base.toString() : base.toString() + "/");
    url.searchParams.set("access_token", current.access_token);
    return fetch(url.toString(), {
      method: "PUT",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ Product: dims })
    });
  };
  let response = await requestOnce(token);
  if (response.status === 401) {
    token = await refreshTrayToken(env, token);
    response = await requestOnce(token);
  }
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok || (data && typeof data.code === "number" && data.code >= 400)) {
    throw new Error("Tray recusou a edicao do produto " + id + " (HTTP " + response.status + "): " + String(data?.message ?? data?.error ?? "falha"));
  }
  return data;
}

function trayProductRows(data: any): any[] {
  if (Array.isArray(data?.Products)) return data.Products;
  if (Array.isArray(data?.products)) return data.products;
  if (Array.isArray(data)) return data;
  return [];
}

function trayProductObject(row: any): any {
  return row?.Product ?? row?.product ?? row ?? {};
}

function html(message: string, status = 200, title = "Stop Kar Mercado Livre") {
  return new Response(
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:Arial,sans-serif;max-width:680px;margin:60px auto;padding:24px"><h1>${title}</h1><p>${message}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/tray/callback" || url.pathname === "/tray/callback/") {
      try {
        return await handleTrayInstall(request, env);
      } catch (error) {
        return html(
          error instanceof Error ? error.message : "Falha ao iniciar a instalacao da Tray.",
          500,
          "Stop Kar - Tray"
        );
      }
    }

    if (url.pathname === "/tray/callback/auth" || url.pathname === "/tray/callback/auth/") {
      try {
        return await handleTrayAuthCallback(request, env);
      } catch (error) {
        return html(
          error instanceof Error ? error.message : "Falha ao concluir a autorizacao da Tray.",
          500,
          "Stop Kar - Tray"
        );
      }
    }

    if (url.pathname === "/health") {
      let connected = false;
      let userId: number | undefined;
      try {
        const token = await loadToken(env);
        connected = Boolean(token?.access_token);
        userId = token?.user_id;
      } catch {
        connected = false;
      }

      return Response.json({
        ok: true,
        service: "Stop Kar Mercado Livre",
        version: SERVER_VERSION,
        mercadolivre_connected: connected,
        user_id: userId
      });
    }

    if (url.pathname === "/oauth/start") {
      try {
        const { clientId, redirectUri, tokens } = requireOAuthConfig(env);
        const state = crypto.randomUUID();
        await tokens.put(`oauth:state:${state}`, "1", { expirationTtl: 600 });

        const authorizeUrl = new URL(MELI_AUTH);
        authorizeUrl.searchParams.set("response_type", "code");
        authorizeUrl.searchParams.set("client_id", clientId);
        authorizeUrl.searchParams.set("redirect_uri", redirectUri);
        authorizeUrl.searchParams.set("state", state);

        return Response.redirect(authorizeUrl.toString(), 302);
      } catch (error) {
        return html(error instanceof Error ? error.message : "Falha ao iniciar OAuth.", 500);
      }
    }

    if (url.pathname === "/oauth/callback") {
      try {
        const { redirectUri, tokens } = requireOAuthConfig(env);
        const error = url.searchParams.get("error");
        if (error) {
          return html(`O Mercado Livre recusou a autorizacao: ${error}`, 400);
        }

        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || !state) {
          return html("Callback sem code/state. Inicie novamente em /oauth/start.", 400);
        }

        const stateKey = `oauth:state:${state}`;
        const validState = await tokens.get(stateKey);
        if (!validState) {
          return html("Estado OAuth invalido ou expirado. Inicie novamente em /oauth/start.", 400);
        }
        await tokens.delete(stateKey);

        const data = await postToken(env, {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri
        });
        const stored = await saveTokenResponse(env, data);

        return html(
          `Conta autorizada com sucesso${stored.user_id ? ` (usuario ${stored.user_id})` : ""}. Os tokens foram guardados com seguranca na Cloudflare. Voce pode fechar esta aba.`
        );
      } catch (error) {
        return html(error instanceof Error ? error.message : "Falha ao concluir OAuth.", 500);
      }
    }

    if (url.pathname === "/oauth/status") {
      try {
        const token = await loadToken(env);
        return Response.json({
          connected: Boolean(token?.access_token),
          user_id: token?.user_id,
          expires_at: token?.expires_at
        });
      } catch {
        return Response.json({ connected: false });
      }
    }

    if (url.pathname === "/notifications") {
      if (request.method === "GET") {
        return Response.json({ ok: true, endpoint: "mercadolivre-notifications" });
      }

      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }

      try {
        const payload = await request.json<any>();
        console.log("Mercado Livre notification", {
          topic: payload?.topic,
          resource: payload?.resource,
          user_id: payload?.user_id,
          application_id: payload?.application_id,
          sent: payload?.sent
        });
      } catch {
        console.log("Mercado Livre notification received without JSON body");
      }

      return new Response(null, { status: 200 });
    }

    if (url.pathname === "/mcp" && env.MCP_SHARED_SECRET) {
      const authorization = request.headers.get("authorization");
      if (authorization !== `Bearer ${env.MCP_SHARED_SECRET}`) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    if (url.pathname === "/mcp") {
      return createMcpHandler(() => createServer(env))(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;

