import assert from "node:assert/strict";
import test from "node:test";
import { renderSavedReply } from "../src/muse.js";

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
