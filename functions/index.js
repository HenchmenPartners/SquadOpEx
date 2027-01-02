const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai");

const geminiApiKey = defineSecret("GEMINI_API_KEY");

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

function resolveModel(rawModel) {
  const requested = String(rawModel || "").trim();
  if (requested === "gemini-2.5-flash") return "gemini-3.5-flash-lite";
  if (ALLOWED_MODELS.has(requested)) return requested;
  return "gemini-3.5-flash-lite";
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

    const chosenModel = resolveModel(model);
    const apiKey = geminiApiKey.value() || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new HttpsError("failed-precondition", "GEMINI_API_KEY secret is missing.");
    }

    try {
      const ai = new GoogleGenAI({ apiKey });
      const safeParts = Array.isArray(parts) ? parts.filter(Boolean) : [];
      const contents = safeParts.length ? [...safeParts, prompt] : prompt;
      const hasSchema =
        responseSchema &&
        typeof responseSchema === "object" &&
        !Array.isArray(responseSchema) &&
        Object.keys(responseSchema).length > 0;

      const config = {
        ...(typeof systemInstruction === "string" && systemInstruction.trim()
          ? { systemInstruction: systemInstruction.trim() }
          : {}),
        ...(hasSchema ? { responseMimeType: "application/json", responseSchema } : {})
      };

      const response = await ai.models.generateContent({
        model: chosenModel,
        contents,
        ...(Object.keys(config).length ? { config } : {})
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
      console.error("squadOpExAi generateContent failed", {
        uid,
        orgId,
        feature: String(feature || "unknown"),
        requestedModel: model || null,
        chosenModel,
        hasSchema: Boolean(responseSchema),
        message: err?.message || String(err),
        status: err?.status || err?.code || null
      });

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
