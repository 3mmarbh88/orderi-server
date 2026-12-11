import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAuthenticatedCaptain } from "./auth.js";

type CaptainAuth = { captain: any; token: string };
type MuseAuth = { captainId: string; tokenId: string; scopes: string[] };

const TOKEN_SCOPES = ["orders:read", "orders:write:pending-approval", "whatsapp:send:pending-approval"];
const MAX_PAGE_SIZE = 50;
const APPROVAL_TTL_MS = 5 * 60 * 1000;

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// JSONB may reorder object keys on storage/retrieval. Canonicalize before hashing
// so approval integrity checks remain stable across the database round trip.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hashApprovalPayload(payload: Record<string, any>): string {
  return sha256(canonicalJson(payload));
}

function hasActiveLicense(captain: Record<string, any> | null | undefined): boolean {
  if (!captain || captain.is_activated !== true || !captain.expires_at) return false;
  const expiry = Date.parse(String(captain.expires_at));
  return Number.isFinite(expiry) && expiry > Date.now();
}

function bearer(req: Request): string {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function jsonError(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ success: false, errorCode: code, error: message });
}

async function requireCaptain(req: Request, res: Response, db: SupabaseClient): Promise<CaptainAuth | null> {
  const auth = await getAuthenticatedCaptain(req, db);
  if (!auth) {
    jsonError(res, 401, "ORDERI_AUTH_REQUIRED", "سجّل الدخول إلى Orderi أولاً.");
    return null;
  }
  if (!hasActiveLicense(auth.captain)) {
    jsonError(res, 403, "ORDERI_LICENSE_INACTIVE", "يلزم أن يكون ترخيص Orderi نشطاً لربط Muse.");
    return null;
  }
  return auth as CaptainAuth;
}

async function requireMuse(req: Request, res: Response, db: SupabaseClient, scope: string): Promise<MuseAuth | null> {
  const rawToken = bearer(req);
  if (!rawToken || rawToken.length > 512) {
    jsonError(res, 401, "MUSE_TOKEN_REQUIRED", "رمز اتصال Muse غير صالح.");
    return null;
  }
  const { data, error } = await db.from("muse_connector_tokens")
    .select("id,captain_id,scopes,expires_at,revoked_at")
    .eq("token_hash", sha256(rawToken))
    .maybeSingle();
  const tokenExpiry = data?.expires_at ? Date.parse(String(data.expires_at)) : Number.NaN;
  if (error || !data || data.revoked_at || !Number.isFinite(tokenExpiry) || tokenExpiry <= Date.now()) {
    jsonError(res, 401, "MUSE_TOKEN_INVALID", "رمز Muse منتهي أو ملغى.");
    return null;
  }
  const scopes = Array.isArray(data.scopes) ? data.scopes : [];
  if (!scopes.includes(scope)) {
    jsonError(res, 403, "MUSE_SCOPE_DENIED", "الصلاحية المطلوبة غير ممنوحة لهذا الاتصال.");
    return null;
  }
  const { data: captain, error: captainError } = await db.from("captains")
    .select("id,is_activated,expires_at")
    .eq("id", data.captain_id)
    .maybeSingle();
  if (captainError || !hasActiveLicense(captain)) {
    jsonError(res, 403, "ORDERI_ACCOUNT_INACTIVE", "حساب Orderi غير نشط أو انتهت صلاحيته.");
    return null;
  }
  await db.from("muse_connector_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  return { captainId: String(data.captain_id), tokenId: String(data.id), scopes };
}

export function renderSavedReply(kind: "accept" | "completion", filter: Record<string, any>, order: Record<string, any>): string {
  const template = String(kind === "accept" ? filter.customResponseTemplate || "" : filter.broadcastReplayTemplate || "");
  if (!template.trim()) throw new Error(kind === "accept" ? "ORDERI_ACCEPT_TEMPLATE_MISSING" : "ORDERI_COMPLETION_TEMPLATE_MISSING");
  const values: Record<string, string> = kind === "accept"
    ? { area: String(order.from_area || "") }
    : {
        doneText: String(filter.broadcastDefaultDoneText || "(تم) ✅"),
        quote: filter.broadcastIncludeQuote === false ? "" : String(order.raw_text || ""),
        from: String(order.from_area || ""),
        to: String(order.to_area || "")
      };
  const allowed = new Set(Object.keys(values));
  const rendered = template.replace(/\{([^{}]+)\}/g, (_match, rawKey: string) => {
    const key = rawKey.trim();
    if (!allowed.has(key)) throw new Error("ORDERI_TEMPLATE_PLACEHOLDER_UNSUPPORTED");
    if (key !== "quote" && !values[key].trim()) throw new Error("ORDERI_TEMPLATE_CONTEXT_MISSING:" + key);
    return values[key];
  });
  if (!rendered.trim()) throw new Error("ORDERI_RENDERED_REPLY_EMPTY");
  return rendered;
}

export function registerMuseRoutes(app: Express, db: SupabaseClient | null) {
  if (!db) return;

  // Issue a connector credential only from an authenticated Orderi session. The raw value is returned once.
  app.post("/api/muse/v1/connect", async (req: Request, res: Response) => {
    try {
      const auth = await requireCaptain(req, res, db);
      if (!auth) return;
      const rawToken = "muse_" + crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
      const { error } = await db.from("muse_connector_tokens").insert({
        captain_id: auth.captain.id,
        token_hash: sha256(rawToken),
        scopes: TOKEN_SCOPES,
        expires_at: expiresAt
      });
      if (error) return jsonError(res, 503, "MUSE_CONNECTOR_STORAGE_UNAVAILABLE", "تعذر حفظ اتصال Muse. تأكد من تطبيق ترحيل قاعدة البيانات.");
      return res.status(201).json({ success: true, token: rawToken, expiresAt, scopes: TOKEN_SCOPES, warning: "احفظ الرمز الآن؛ لن يظهر مرة أخرى." });
    } catch {
      return jsonError(res, 500, "MUSE_CONNECT_FAILED", "تعذر إنشاء اتصال Muse.");
    }
  });

  app.post("/api/muse/v1/connect/revoke", async (req: Request, res: Response) => {
    const auth = await requireCaptain(req, res, db);
    if (!auth) return;
    const { error } = await db.from("muse_connector_tokens").update({ revoked_at: new Date().toISOString() })
      .eq("captain_id", auth.captain.id).is("revoked_at", null);
    if (error) return jsonError(res, 503, "MUSE_REVOKE_FAILED", "تعذر إلغاء اتصال Muse.");
    return res.json({ success: true, revoked: true });
  });

  app.get("/api/muse/v1/health", async (req, res) => {
    const auth = await requireMuse(req, res, db, "orders:read");
    if (!auth) return;
    return res.json({ success: true, service: "orderi-muse-connector", readOnly: true, accountBound: true });
  });

  app.get("/api/muse/v1/orders", async (req, res) => {
    const auth = await requireMuse(req, res, db, "orders:read");
    if (!auth) return;
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(String(req.query.limit || "20"), 10) || 20));
    let query = db.from("orders").select("id,from_area,to_area,price,raw_text,group_name,sender_name,sender_phone,received_at,status,source,is_direct_private")
      .eq("captain_id", auth.captainId).order("received_at", { ascending: false }).limit(limit);
    if (typeof req.query.status === "string" && req.query.status.length <= 32) query = query.eq("status", req.query.status);
    if (typeof req.query.after === "string" && Number.isFinite(Date.parse(req.query.after))) query = query.gt("received_at", req.query.after);
    const { data, error } = await query;
    if (error) return jsonError(res, 503, "ORDER_READ_FAILED", "تعذر قراءة طلبات هذا الحساب.");
    return res.json({ success: true, orders: data || [] });
  });

  app.get("/api/muse/v1/orders/:id", async (req, res) => {
    const auth = await requireMuse(req, res, db, "orders:read");
    if (!auth) return;
    const { data, error } = await db.from("orders")
      .select("id,from_area,to_area,price,raw_text,group_name,sender_name,sender_phone,received_at,status,source,is_direct_private,payload")
      .eq("captain_id", auth.captainId).eq("id", req.params.id).maybeSingle();
    if (error) return jsonError(res, 503, "ORDER_READ_FAILED", "تعذر قراءة الطلب.");
    if (!data) return jsonError(res, 404, "ORDER_NOT_FOUND", "الطلب غير موجود في حسابك.");
    return res.json({ success: true, order: data });
  });

  app.get("/api/muse/v1/filter-settings", async (req, res) => {
    const auth = await requireMuse(req, res, db, "orders:read");
    if (!auth) return;
    const { data, error } = await db.from("captain_settings").select("settings").eq("captain_id", auth.captainId).maybeSingle();
    if (error) return jsonError(res, 503, "FILTER_SETTINGS_UNAVAILABLE", "تعذر قراءة إعدادات الفلتر.");
    const settings = data?.settings || {};
    return res.json({ success: true, filter: {
      customResponseTemplate: settings.customResponseTemplate || "",
      broadcastReplayTemplate: settings.broadcastReplayTemplate || "",
      broadcastDefaultDoneText: settings.broadcastDefaultDoneText || "",
      broadcastIncludeQuote: settings.broadcastIncludeQuote !== false,
      allowAccessibilityAutoOutreach: settings.allowAccessibilityAutoOutreach === true,
      whatsAppBridgeEnabled: settings.whatsAppBridgeEnabled === true,
      preferBridgeOutreach: settings.preferBridgeOutreach === true
    } });
  });

  // This server does not persist WhatsApp message bodies. Do not fabricate a message feed.
  app.get("/api/muse/v1/messages", async (req, res) => {
    const auth = await requireMuse(req, res, db, "messages:read");
    if (!auth) return;
    return jsonError(res, 503, "BRIDGE_MESSAGE_ADAPTER_REQUIRED", "قراءة الرسائل تتطلب ربطاً آمناً بخدمة WhatsApp Bridge؛ لم يتم تفعيلها في هذه المرحلة.");
  });

  app.post("/api/muse/v1/approvals", async (req, res) => {
    const requestedType = String(req.body?.type || "");
    const scope = requestedType.startsWith("reply_") ? "whatsapp:send:pending-approval" : "orders:write:pending-approval";
    const auth = await requireMuse(req, res, db, scope);
    if (!auth) return;
    if (!["close_order", "reopen_order", "reply_accept", "reply_completion"].includes(requestedType)) {
      return jsonError(res, 400, "APPROVAL_TYPE_INVALID", "نوع الإجراء غير مدعوم.");
    }
    const orderId = String(req.body?.orderId || "").trim();
    if (!orderId || orderId.length > 128) return jsonError(res, 400, "ORDER_ID_REQUIRED", "رقم الطلب مطلوب.");
    const { data: order, error: orderError } = await db.from("orders")
      .select("id,from_area,to_area,raw_text,sender_phone,status")
      .eq("captain_id", auth.captainId).eq("id", orderId).maybeSingle();
    if (orderError) return jsonError(res, 503, "ORDER_READ_FAILED", "تعذر التحقق من الطلب.");
    if (!order) return jsonError(res, 404, "ORDER_NOT_FOUND", "الطلب غير موجود في حسابك.");

    let payload: Record<string, any> = { type: requestedType, orderId, currentStatus: order.status };
    if (requestedType.startsWith("reply_")) {
      if (!order.sender_phone) return jsonError(res, 409, "RECIPIENT_UNVERIFIED", "لا يوجد رقم مستلم موثوق لهذا الطلب؛ لن يتم تجهيز رد.");
      const { data: settings, error: settingsError } = await db.from("captain_settings").select("settings").eq("captain_id", auth.captainId).maybeSingle();
      if (settingsError) return jsonError(res, 503, "FILTER_SETTINGS_UNAVAILABLE", "تعذر قراءة إعدادات الفلتر.");
      try {
        const renderedText = renderSavedReply(requestedType === "reply_accept" ? "accept" : "completion", settings?.settings || {}, order);
        payload = { ...payload, recipient: order.sender_phone, destination: "whatsapp_private", renderedText, templateType: requestedType === "reply_accept" ? "customResponseTemplate" : "broadcastReplayTemplate" };
      } catch (error) {
        const code = error instanceof Error ? error.message : "ORDERI_TEMPLATE_INVALID";
        return jsonError(res, 409, code, "تعذر تجهيز الرد من قالب Orderi؛ راجع إعدادات ضبط الفلتر والبيانات المطلوبة.");
      }
    }

    const payloadHash = hashApprovalPayload(payload);
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
    const { data: approval, error } = await db.from("muse_approvals").insert({
      captain_id: auth.captainId,
      connector_token_id: auth.tokenId,
      request_type: requestedType,
      order_id: orderId,
      payload,
      payload_hash: payloadHash,
      status: "pending",
      expires_at: expiresAt
    }).select("id,request_type,order_id,payload,payload_hash,status,expires_at").single();
    if (error || !approval) return jsonError(res, 503, "APPROVAL_STORAGE_UNAVAILABLE", "تعذر حفظ طلب الموافقة.");
    return res.status(201).json({ success: true, approval, note: "لا ينفذ هذا الطلب أي إرسال أو تعديل. يجب تأكيده من واجهة Orderi الموثقة." });
  });


  app.get("/api/muse/v1/approvals/pending", async (req, res) => {
    const auth = await requireCaptain(req, res, db);
    if (!auth) return;
    const { data, error } = await db.from("muse_approvals")
      .select("id,request_type,order_id,payload,payload_hash,status,expires_at,created_at")
      .eq("captain_id", auth.captain.id).eq("status", "pending")
      .gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(30);
    if (error) return jsonError(res, 503, "APPROVAL_INBOX_UNAVAILABLE", "تعذر تحميل طلبات الموافقة.");
    return res.json({ success: true, approvals: data || [] });
  });

  app.post("/api/muse/v1/approvals/:id/reject", async (req, res) => {
    const auth = await requireCaptain(req, res, db);
    if (!auth) return;
    const { data, error } = await db.from("muse_approvals")
      .update({ status: "rejected" }).eq("id", req.params.id)
      .eq("captain_id", auth.captain.id).eq("status", "pending")
      .gt("expires_at", new Date().toISOString()).select("id,status").maybeSingle();
    if (error || !data) return jsonError(res, 409, "APPROVAL_NOT_PENDING", "طلب الموافقة غير موجود أو انتهت صلاحيته.");
    return res.json({ success: true, approval: data });
  });

  // Human confirmation is accepted only with the user's Orderi session, never with a Muse token.
  app.post("/api/muse/v1/approvals/:id/confirm", async (req, res) => {
    const auth = await requireCaptain(req, res, db);
    if (!auth) return;
    const { data: pending, error: readError } = await db.from("muse_approvals")
      .select("id,payload,payload_hash,status,expires_at")
      .eq("id", req.params.id).eq("captain_id", auth.captain.id).maybeSingle();
    if (readError || !pending) return jsonError(res, 404, "APPROVAL_NOT_FOUND", "طلب الموافقة غير موجود.");
    const approvalExpiry = Date.parse(String(pending.expires_at || ""));
    if (pending.status !== "pending" || !Number.isFinite(approvalExpiry) || approvalExpiry <= Date.now()) {
      return jsonError(res, 409, "APPROVAL_EXPIRED_OR_USED", "انتهت صلاحية طلب الموافقة أو تم استخدامه.");
    }
    if (!pending.payload || hashApprovalPayload(pending.payload) !== pending.payload_hash) {
      return jsonError(res, 409, "APPROVAL_PAYLOAD_INTEGRITY_FAILED", "تم تغيير بيانات طلب الموافقة أو تعذر التحقق منها؛ لن يتم اعتماده.");
    }
    const { data: updated, error } = await db.from("muse_approvals")
      .update({ status: "approved", approved_at: new Date().toISOString(), approved_by: auth.captain.id })
      .eq("id", pending.id).eq("captain_id", auth.captain.id).eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .select("id,status,approved_at,payload,payload_hash").maybeSingle();
    if (error || !updated) return jsonError(res, 409, "APPROVAL_RACE_OR_EXPIRED", "تعذر اعتماد الطلب؛ ربما انتهت صلاحيته أو سبق استخدامه.");
    return res.json({ success: true, approval: updated, note: "تم تسجيل الموافقة فقط؛ التنفيذ يحتاج واجهة تنفيذ آمنة مرتبطة بخدمة Bridge." });
  });
}
