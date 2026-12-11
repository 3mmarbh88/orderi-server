import assert from "node:assert/strict";
import test from "node:test";
import { hashApprovalPayload, renderSavedReply } from "../src/muse.js";

test("accept reply uses the saved Orderi template and trusted pickup area", () => {
  assert.equal(renderSavedReply("accept", {
    customResponseTemplate: "مندوب متواجد في ({area}) 🚗"
  }, { from_area: "المنامة" }), "مندوب متواجد في (المنامة) 🚗");
});

test("completion reply honors saved quote preference and route values", () => {
  assert.equal(renderSavedReply("completion", {
    broadcastReplayTemplate: "{doneText}\n> {quote}\n{from} إلى {to}",
    broadcastDefaultDoneText: "تم الإنجاز",
    broadcastIncludeQuote: false
  }, { raw_text: "النص الأصلي", from_area: "المنامة", to_area: "الرفاع" }),
  "تم الإنجاز\n> \nالمنامة إلى الرفاع");
});

test("empty templates block instead of generating text", () => {
  assert.throws(() => renderSavedReply("accept", {}, { from_area: "المنامة" }), /ORDERI_ACCEPT_TEMPLATE_MISSING/);
});

test("unknown and incomplete placeholders block the reply", () => {
  assert.throws(() => renderSavedReply("accept", { customResponseTemplate: "رد {phone}" }, { from_area: "المنامة" }), /ORDERI_TEMPLATE_PLACEHOLDER_UNSUPPORTED/);
  assert.throws(() => renderSavedReply("accept", { customResponseTemplate: "رد {area}" }, {}), /ORDERI_TEMPLATE_CONTEXT_MISSING:area/);
});


test("approval payload hashes are independent of JSON object key order", () => {
  const first = {
    type: "reply_accept",
    orderId: "ord-123",
    context: { to: "الرفاع", from: "المنامة" },
    flags: ["private", "approved-only"]
  };
  const reordered = {
    flags: ["private", "approved-only"],
    context: { from: "المنامة", to: "الرفاع" },
    orderId: "ord-123",
    type: "reply_accept"
  };
  assert.equal(hashApprovalPayload(first), hashApprovalPayload(reordered));
});

test("approval payload hashes change when an approved field is tampered with", () => {
  const original = { type: "reply_accept", orderId: "ord-123", recipient: "97333333333", renderedText: "أنا في المنامة" };
  const tampered = { ...original, recipient: "97339999999" };
  assert.notEqual(hashApprovalPayload(original), hashApprovalPayload(tampered));
});
