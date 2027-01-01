const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai");

const geminiApiKey = defineSecret("GEMINI_API_KEY");
const resendApiKey = defineSecret("RESEND_API_KEY");

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const DAILY_AI_LIMIT = 5;
const PAID_TIERS = new Set(["single_team", "organization"]);
const ALLOWED_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-2.5-flash"
]);
const ALLOWED_CONTINUE_ORIGINS = new Set([
  "https://squadopex.com",
  "https://www.squadopex.com",
  "https://squadopex-5c5f4.web.app",
  "https://squadopex-5c5f4.firebaseapp.com"
]);

function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function normalizeTier(raw) {
  const v = String(raw || "free").trim().toLowerCase();
  if (v === "org" || v === "organization") return "organization";
  if (v === "single_team" || v === "single-team" || v === "team") return "single_team";
  return "free";
}

function isOrgNotExpired(orgData) {
  const exp = orgData?.expiresAt;
  if (!exp) return true;
  if (typeof exp.toMillis === "function") return exp.toMillis() > Date.now();
  if (typeof exp.seconds === "number") return exp.seconds * 1000 > Date.now();
  const parsed = Date.parse(exp);
  return Number.isNaN(parsed) ? true : parsed > Date.now();
}

function isKillSwitchActive(cfgSnap) {
  if (!cfgSnap || !cfgSnap.exists) return false;
  const data = cfgSnap.data() || {};
  return data.killSwitch === true || data.enabled === false;
}

function sanitizeContinueUrl(rawUrl) {
  const fallback = "https://www.squadopex.com/index.html";
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (ALLOWED_CONTINUE_ORIGINS.has(parsed.origin)) {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

exports.squadOpExAi = onCall(
  {
    region: "us-central1",
    enforceAppCheck: true,
    secrets: [geminiApiKey],
    timeoutSeconds: 120,
    maxInstances: 20
  },
  async (request) => {
    const auth = request.auth;
    if (!auth) {
      throw new HttpsError("unauthenticated", "Sign in required.");
    }
    if (auth.token?.email_verified !== true) {
      throw new HttpsError("permission-denied", "Verify your email before using AI.");
    }

    const { orgId, feature, prompt, systemInstruction, responseSchema, parts, model } = request.data || {};
    if (!orgId || typeof prompt !== "string" || !prompt.trim()) {
      throw new HttpsError("invalid-argument", "Missing orgId or prompt.");
    }

    const uid = auth.uid;
    const isPlatformAdmin = auth.token?.admin === true;
    const dayKey = utcDayKey();
    const controlRef = db.collection("platform_config").doc("ai_controls");
    const usageRef = db.collection("ai_usage_daily").doc(`${uid}_${dayKey}`);
    const orgRef = db.collection("organizations").doc(orgId);
    const memberRef = orgRef.collection("members").doc(uid);

    const quota = await db.runTransaction(async (tx) => {
      const [ctrlSnap, orgSnap, memberSnap, usageSnap] = await Promise.all([
        tx.get(controlRef),
        tx.get(orgRef),
        tx.get(memberRef),
        tx.get(usageRef)
      ]);

      if (isKillSwitchActive(ctrlSnap)) {
        const reason = ctrlSnap.data()?.reason || "AI is temporarily paused by platform admin.";
        throw new HttpsError("unavailable", reason);
      }

      if (!orgSnap.exists) {
        throw new HttpsError("not-found", "Organization not found.");
      }

      if (!isPlatformAdmin && !memberSnap.exists) {
        throw new HttpsError("permission-denied", "Not a member of this organization.");
      }

      const org = orgSnap.data() || {};
      const tier = normalizeTier(org.tier);
      const status = String(org.status || "active").toLowerCase();
      const isPaidActive = status === "active" && PAID_TIERS.has(tier) && isOrgNotExpired(org);

      if (!isPlatformAdmin && !isPaidActive) {
        throw new HttpsError("permission-denied", "Not available on free tier");
      }

      const currentCount = usageSnap.exists ? Number(usageSnap.data()?.count || 0) : 0;
      if (!isPlatformAdmin && currentCount >= DAILY_AI_LIMIT) {
        throw new HttpsError(
          "resource-exhausted",
          `Daily AI limit reached (${DAILY_AI_LIMIT}/${DAILY_AI_LIMIT} pulls used for ${dayKey}).`
        );
      }

      const nextCount = currentCount + 1;
      const alertThreshold = Math.max(1, Number(ctrlSnap.data()?.alertAt || DAILY_AI_LIMIT));
      const reachedAlert = nextCount >= alertThreshold;

      tx.set(
        usageRef,
        {
          uid,
          email: auth.token?.email || "",
          orgId,
          dayKey,
          count: nextCount,
          limit: DAILY_AI_LIMIT,
          lastFeature: String(feature || "unknown"),
          alertTriggeredAt: reachedAlert
            ? (usageSnap.data()?.alertTriggeredAt || admin.firestore.FieldValue.serverTimestamp())
            : null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      if (reachedAlert && !usageSnap.data()?.alertTriggeredAt) {
        const alertRef = db.collection("ai_alerts").doc(`${uid}_${dayKey}`);
        tx.set(
          alertRef,
          {
            uid,
            email: auth.token?.email || "",
            orgId,
            dayKey,
            count: nextCount,
            limit: DAILY_AI_LIMIT,
            feature: String(feature || "unknown"),
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          },
          { merge: true }
        );
      }

      return { used: nextCount, remaining: Math.max(0, DAILY_AI_LIMIT - nextCount), dayKey };
    });

    const chosenModel = ALLOWED_MODELS.has(model) ? model : "gemini-3.5-flash-lite";

    try {
      const apiKey = geminiApiKey.value() || process.env.GEMINI_API_KEY;
      const ai = new GoogleGenAI({ apiKey });
      const contents = Array.isArray(parts) && parts.length ? [...parts, prompt] : prompt;

      const config = {
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(responseSchema ? { responseMimeType: "application/json", responseSchema } : {})
      };

      if (chosenModel === "gemini-2.5-flash") {
        config.temperature = 0.25;
      }

      const response = await ai.models.generateContent({
        model: chosenModel,
        contents,
        config
      });

      const text = typeof response?.text === "string" ? response.text : "";
      if (!text.trim()) {
        throw new Error("AI returned an empty response.");
      }

      return {
        text,
        quota
      };
    } catch (err) {
      if (!isPlatformAdmin) {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(usageRef);
          if (!snap.exists) return;
          const cur = Number(snap.data()?.count || 0);
          tx.set(
            usageRef,
            {
              count: Math.max(0, cur - 1),
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            },
            { merge: true }
          );
        }).catch(() => {});
      }
      throw new HttpsError("internal", err?.message || "AI generation failed.");
    }
  }
);

exports.sendBrandedPasswordReset = onCall(
  {
    region: "us-central1",
    secrets: [resendApiKey],
    timeoutSeconds: 30,
    maxInstances: 10
  },
  async (request) => {
    const rawEmail = String(request.data?.email || "").trim().toLowerCase();
    if (!rawEmail || !rawEmail.includes("@") || rawEmail.length > 254) {
      throw new HttpsError("invalid-argument", "A valid email address is required.");
    }

    const continueUrl = sanitizeContinueUrl(request.data?.continueUrl);

    // Lightweight per-email cooldown (60 seconds) to prevent reset-email spam
    const cooldownId = rawEmail.replace(/[^a-z0-9]/g, "_").slice(0, 120);
    const cooldownRef = db.collection("password_reset_limits").doc(cooldownId);
    const nowMs = Date.now();
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(cooldownRef);
      const lastSentMs = snap.exists ? Number(snap.data()?.lastSentMs || 0) : 0;
      if (nowMs - lastSentMs < 60_000) {
        throw new HttpsError("resource-exhausted", "Please wait 60 seconds before requesting another reset link.");
      }
      tx.set(cooldownRef, { email: rawEmail, lastSentMs: nowMs, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    });

    // Return success even if user does not exist so accounts cannot be enumerated
    try {
      await admin.auth().getUserByEmail(rawEmail);
    } catch (err) {
      if (err?.code === "auth/user-not-found") {
        return { ok: true };
      }
      throw new HttpsError("internal", "Unable to verify account.");
    }

    const resetLink = await admin.auth().generatePasswordResetLink(rawEmail, {
      url: continueUrl,
      handleCodeInApp: false
    });

    const apiKey = resendApiKey.value() || process.env.RESEND_API_KEY;
    if (!apiKey) {
      throw new HttpsError("failed-precondition", "RESEND_API_KEY secret is not configured.");
    }

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: "SquadOpEx <noreply@squadopex.com>",
        to: [rawEmail],
        subject: "Reset your SquadOpEx password",
        html: `
          <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#0f172a;color:#f8fafc;border-radius:12px;">
            <h2 style="margin:0 0 12px;color:#38bdf8;">SquadOpEx Password Reset</h2>
            <p style="margin:0 0 18px;color:#cbd5e1;line-height:1.5;">
              We received a request to reset the password for <strong>${rawEmail}</strong>. Click the button below to choose a new password.
            </p>
            <a href="${resetLink}" style="display:inline-block;padding:12px 20px;background:#3b82f6;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">
              Reset Password
            </a>
            <p style="margin:18px 0 0;font-size:12px;color:#94a3b8;line-height:1.5;">
              If you didn't request this, you can safely ignore this email.
            </p>
          </div>
        `
      })
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      console.error("Resend error:", resp.status, errBody);
      throw new HttpsError("internal", "Failed to send reset email.");
    }

    return { ok: true };
  }
);
