import { createVerify } from "node:crypto";

const TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

const SANDBOX_PUBLIC_KEYS = [
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjNkSX6p+goDPaPAYuTzT
zKTCBeLhh8FkPMbZxDKTUxF93dOwiC7jsdx7KyopupeLosiVlbs+gpAJ7XBQP/Ex
giyzXC9TljpyvkUQfyRPMAMKq+BzxdUliTl6hgrLBsH28CP5FuPHCsfxDXe7mDtv
9H4mP3SKO0HfkZ45tudxD9CWbwWKF0lU9LRbLlJ0y7KEaK7Rv9fI1Dp/KPT+9pls
tU+CPNKaxJjGRKGuxW2AOCabSD0cTZNXki+K51mNoma7Mj1HMhnsR68FGJvCqk1q
Wsr3q8+EUMVPBMX+5nKATfZYGvxg4ytzT8pnEVeWl6phYKviB9aVVwurh1gDJB4r
lQIDAQAB
-----END PUBLIC KEY-----`,
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAp14gezqq4dGWu7EZ7BHx
8wD3y1hqxwQR7UYPXtXJP+WngN4wqwatjsnQaRGnmdPRG8VEzUzw9PlR7t7P24uW
+J08xBrtTVouD2MKglcIcy13rt1XL79zr/LIAFMFI6f4O8/OQi1xsGsZ6xarD+wl
OQKG4W66I3yp2jNAbge25eSPuo0BNqPWvebMcIYJu4f3Fxu1eDgeM6zCEqLc6+jX
cNTP/zFHCvQaiIlLOqfgXDRPBcHPPZ2qcB99UVPAHXBKsKdtBB2w2qT2l99MlTAB
iRy+IKtVQcQyRP7T8blegO25x35G2CZ3VCKPkmUen3eXQ4+r5fVlzEIBSfNvBwT9
jQIDAQAB
-----END PUBLIC KEY-----`
];

const PRODUCTION_PUBLIC_KEYS = [
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjCGhkjg1PQe0WVHCYdTT
2luqzXhKfeStALWlEcMpHqYusd6dAU4vZ9bGQns/OYe/H2cIxEPvRJnRcipMKvVZ
pzAFEKHQLiXdeuNcxkAaxEZEwMAmFdVGmNLZbpi579r2s6Q++zYy0OHb9awY/2z0
OYRwV5XN7SCrqIlf1tEHfxKV2cJDCFW030nnRMoWisQ9KXG3Ihvjj4tOQimPCtzp
SDtlf6QFmg/WZBIOEdLro9oROztK6PwrI/yG5ZFaUCQYfY8fw0y1/PI3heEf8z5k
xA466LdSqCeVdGwfjKy9ZHown8XiiPI82HnBrMP3UPX4efEfopbP4SpDFOEwRNA9
FQIDAQAB
-----END PUBLIC KEY-----`,
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxZJxNmpNYjxFCBa2P6Ad
wzDDuDKOKAgiTBrQvJGuX/l2u32N4d4FYw99md16rf1iIcxD70/KG9nWrltrxbIs
bm9+bCHVLKMfdjaJQCBGXN/WW6W1XaGQQPft9UlmAwA/uMKTsN/2XqFjoKSJoe9e
Xz/p3pGn66oBTCwvzDqma46GxF92atiOt6CEcRl8P+dDKJlYY7fcxiuNMeDMOOla
KMxUz9nMgJ6uESK/kS8C8+hGuiCWgKeIRm/ONL5Gk/lypWzrphaKcWqpBGZxpNAL
AVmPY9ke4+RxyojkEre4d5sT2C21oAQVHyGewd0ttQ/bK59X17+yg5FOfRpI1BKj
7wIDAQAB
-----END PUBLIC KEY-----`
];

function flattenPayload(value, prefix = "", entries = []) {
  if (value === null || value === undefined || value === "") return entries;

  if (Array.isArray(value)) {
    if (value.length === 0) return entries;
    value.forEach((item, index) => {
      flattenPayload(item, prefix ? `${prefix}.${index}` : String(index), entries);
    });
    return entries;
  }

  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return entries;
    for (const [key, nested] of Object.entries(value)) {
      flattenPayload(nested, prefix ? `${prefix}.${key}` : key, entries);
    }
    return entries;
  }

  entries.push(`${prefix}=${String(value)}`);
  return entries;
}

export function verifyMayaWebhookSignature(payload, signatureHex, nonce, publicKeys) {
  const flattened = flattenPayload(payload).sort().join("&");
  const signedMessage = `${flattened}&nonce=${nonce}`;

  return publicKeys.some((publicKey) => {
    try {
      const verifier = createVerify("RSA-SHA256");
      verifier.update(signedMessage);
      verifier.end();
      return verifier.verify(publicKey, signatureHex, "hex");
    } catch {
      return false;
    }
  });
}

function parseSignatureHeader(header) {
  if (typeof header !== "string") return null;

  const values = {};
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    values[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }

  if (!values.nonce || !values.v1 || !/^[a-f0-9]+$/i.test(values.v1) || values.v1.length % 2 !== 0) {
    return null;
  }

  return values;
}

export function verifyMayaWebhookRequest(
  payload,
  signatureHeader,
  timestampHeader,
  mayaBaseUrl,
  now = Date.now()
) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;

  const timestamp = Number(timestampHeader);
  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    Math.abs(now - timestamp) > TIMESTAMP_TOLERANCE_MS
  ) {
    return false;
  }

  const signature = parseSignatureHeader(signatureHeader);
  if (!signature) return false;

  let hostname;
  try {
    hostname = new URL(mayaBaseUrl).hostname;
  } catch {
    return false;
  }

  const keys = hostname.includes("sandbox")
    ? SANDBOX_PUBLIC_KEYS
    : PRODUCTION_PUBLIC_KEYS;

  return verifyMayaWebhookSignature(payload, signature.v1, signature.nonce, keys);
}
