import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  verifyMayaWebhookRequest,
  verifyMayaWebhookSignature
} from "../src/utils/mayaWebhookSecurity.js";

const payload = {
  id: "payment-123",
  isPaid: true,
  paymentStatus: "PAYMENT_SUCCESS",
  amount: 10,
  currency: "PHP",
  fundSource: { type: "paymaya", details: { last4: "4154" } }
};
const nonce = "test-nonce-123";
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

function createSignature(body) {
  const flatten = (value, prefix = "", output = []) => {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (item === null || item === undefined || item === "") continue;
      if (Array.isArray(item)) {
        item.forEach((entry, index) => {
          if (entry && typeof entry === "object") flatten(entry, `${name}.${index}`, output);
          else if (entry !== null && entry !== "") output.push(`${name}.${index}=${String(entry)}`);
        });
      } else if (typeof item === "object") {
        if (Object.keys(item).length) flatten(item, name, output);
      } else {
        output.push(`${name}=${String(item)}`);
      }
    }
    return output;
  };
  const message = `${flatten(body).sort().join("&")}&nonce=${nonce}`;
  return sign("RSA-SHA256", Buffer.from(message), privateKey).toString("hex");
}

test("verifies a correctly signed nested Maya webhook payload", () => {
  const signature = createSignature(payload);
  assert.equal(
    verifyMayaWebhookSignature(payload, signature, nonce, [publicKey]),
    true
  );
});

test("rejects a payload changed after signing", () => {
  const signature = createSignature(payload);
  assert.equal(
    verifyMayaWebhookSignature({ ...payload, amount: 999 }, signature, nonce, [publicKey]),
    false
  );
});

test("rejects an expired or malformed timestamp before signature verification", () => {
  const timestamp = Date.now() - (5 * 60 * 1000 + 1);
  const signature = createSignature(payload);
  assert.equal(
    verifyMayaWebhookRequest(
      payload,
      `nonce=${nonce},v1=${signature}`,
      String(timestamp),
      "https://pg-sandbox.paymaya.com",
      Date.now()
    ),
    false
  );
});

test("rejects a missing signature header", () => {
  assert.equal(
    verifyMayaWebhookRequest(payload, undefined, String(Date.now()), "https://pg-sandbox.paymaya.com"),
    false
  );
});

