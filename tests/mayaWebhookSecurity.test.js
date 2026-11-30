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

test("verifies Maya's published Sandbox webhook signature example", () => {
  const mayaPayload = {
    id: "e732f996-cb87-4120-b712-166d8183c01d",
    isPaid: true,
    status: "PAYMENT_SUCCESS",
    amount: 10,
    currency: "PHP",
    canVoid: true,
    canRefund: true,
    canCapture: false,
    createdAt: "2021-07-01T08:26:13.000Z",
    updatedAt: "2021-07-01T08:26:16.000Z",
    fundSource: {
      type: "paymaya",
      description: "PayMaya Account",
      details: {
        scheme: "master-card",
        last4: "4154",
        first6: "545301",
        masked: "545301******4154",
        issuer: "Others"
      }
    }
  };
  const mayaNonce = "4f6e517387d0a3fcb36ec0a15b04c654";
  const mayaSignature = "735191a366cba78821520cc19439fc28846375c7ab1e0b2ee71dc6e2492880f7f28bd88f9ca3bc58d0cc46a7ab94596bfd8cfc3a488754654264e13db9c48a35fcded7c1b5238beddf4d1a587340e1f8771f73707c5fd406f9b50260e5054da8d9436e638ff8382191afb5415bb31bc0a73008870deba759d0698b80dca5ec4ca2fd1910e3df3c1c236de42c3fc09ccdcb466f579cc8459c65b54e7b04d1854a84d457aab4cc72200ea09ee5e39347cf16177a58990c73c55b40642970d51a7482a358a615b3b913267c2d5ee8037643f5d63dfd04615e6a5a21b12c12b0e1a9815f6dfdd86b660a795160da7694d2386c869698c81f2217ca56568688ddf7ce";
  const mayaTimestamp = "1747713653487";

  assert.equal(
    verifyMayaWebhookRequest(
      mayaPayload,
      `nonce=${mayaNonce},v1=${mayaSignature}`,
      mayaTimestamp,
      "https://pg-sandbox.paymaya.com",
      Number(mayaTimestamp)
    ),
    true
  );
});
