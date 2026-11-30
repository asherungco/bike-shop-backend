import test from "node:test";
import assert from "node:assert/strict";
import { verifyMayaWebhookRequest } from "../src/utils/mayaWebhookSecurity.js";

const payload = {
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

const nonce = "4f6e517387d0a3fcb36ec0a15b04c654";
const signature = "735191a366cba78821520cc19439fc28846375c7ab1e0b2ee71dc6e2492880f7f28bd88f9ca3bc58d0cc46a7ab94596bfd8cfc3a488754654264e13db9c48a35fcded7c1b5238beddf4d1a587340e1f8771f73707c5fd406f9b50260e5054da8d9436e638ff8382191afb5415bb31bc0a73008870deba759d0698b80dca5ec4ca2fd1910e3df3c1c236de42c3fc09ccdcb466f579cc8459c65b54e7b04d1854a84d457aab4cc72200ea09ee5e39347cf16177a58990c73c55b40642970d51a7482a358a615b3b913267c2d5ee8037643f5d63dfd04615e6a5a21b12c12b0e1a9815f6dfdd86b660a795160da7694d2386c869698c81f2217ca56568688ddf7ce";
const timestamp = "1747713653487";
const mayaBaseUrl = "https://pg-sandbox.paymaya.com";

test("accepts Maya's published Sandbox signature example", () => {
  assert.equal(
    verifyMayaWebhookRequest(
      payload,
      `nonce=${nonce},v1=${signature}`,
      timestamp,
      mayaBaseUrl,
      Number(timestamp)
    ),
    true
  );
});

test("rejects a payload changed after signing", () => {
  assert.equal(
    verifyMayaWebhookRequest(
      { ...payload, amount: 999 },
      `nonce=${nonce},v1=${signature}`,
      timestamp,
      mayaBaseUrl,
      Number(timestamp)
    ),
    false
  );
});

test("rejects a stale webhook timestamp", () => {
  assert.equal(
    verifyMayaWebhookRequest(
      payload,
      `nonce=${nonce},v1=${signature}`,
      timestamp,
      mayaBaseUrl,
      Number(timestamp) + 5 * 60 * 1000 + 1
    ),
    false
  );
});
