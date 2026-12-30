const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const { GoogleGenAI } = require("@google/genai");

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const MONTHLY_AI_LIMIT = 5;
const PAID_TIERS = new Set(["single_team", "organization"]);
const ALLOWED_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-2.5-flash"
]);

function monthKeyUTC(date = new Date()) {
  return date.toISOString().slice(0, 7); // YYYY-MM
}

function isKillSwitchActive(cfg) {
  if (!cfg || !cfg.exists) return false;
  const data = cfg.data() || {};
  return data.killSwitch === true || data.enabled === false;
}

exports.squadOpExAi = onCall(
  {
    region: "us-central1",
    enforceAppCheck: true,
    secrets: ["GEMINI_API_KEY"],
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
    const monthKey = monthKeyUTC();
    const controlRef = db.collection("platform_config").doc("ai_controls");
    const usageRef = db.collection("ai_usage_monthly").doc(`${uid}_${monthKey}`);
    const orgRef = db.collection("organizations").doc(orgId);
    const memberRef = orgRef.collection("members").doc(uid);

    const quota = await db.runTransaction(async (tx) => {
      const [ctrlSnap, orgSnap, memberSnap, usageSnap] = await Promise.all([
        tx.get(controlRef),
        tx.get(orgRef),
        tx.get(memberRef),
        tx.get(usageRef)
      ]);

      // Emergency kill switch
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
      const tier = String(org.tier || "free").toLowerCase();
      const expiresMs = org.expiresAt && typeof org.expiresAt.toMillis === "function"
        ? org.expiresAt.toMillis()
        : null;
      const notExpired = expiresMs === null || expiresMs > Date.now();
      const isPaidActive = org.status === "active" && PAID_TIERS.has(tier) && notExpired;

      if (!isPlatformAdmin && !isPaidActive) {
        throw new HttpsError("permission-denied", "Not available on free tier");
      }

      const currentCount = usageSnap.exists ? Number(usageSnap.data()?.count || 0) : 0;
      if (!isPlatformAdmin && currentCount >= MONTHLY_AI_LIMIT) {
        throw new HttpsError(
          "resource-exhausted",
          `Monthly AI limit reached (${MONTHLY_AI_LIMIT}/${MONTHLY_AI_LIMIT} pulls used for ${monthKey}).`
        );
      }

      const nextCount = currentCount + 1;
      const alertThreshold = Number(ctrlSnap.data()?.alertAt || MONTHLY_AI_LIMIT);
      const reachedAlert = nextCount >= alertThreshold;

      tx.set(
        usageRef,
        {
          uid,
          email: auth.token?.email || "",
          orgId,
          monthKey,
          count: nextCount,
          limit: MONTHLY_AI_LIMIT,
          lastFeature: String(feature || "unknown"),
          alertTriggeredAt: reachedAlert
            ? (usageSnap.data()?.alertTriggeredAt || admin.firestore.FieldValue.serverTimestamp())
            : null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      if (reachedAlert && !usageSnap.data()?.alertTriggeredAt) {
        const alertRef = db.collection("ai_alerts").doc(`${uid}_${monthKey}`);
        tx.set(
          alertRef,
          {
            uid,
            email: auth.token?.email || "",
            orgId,
            monthKey,
            count: nextCount,
            limit: MONTHLY_AI_LIMIT,
            feature: String(feature || "unknown"),
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          },
          { merge: true }
        );
      }

      return { used: nextCount, remaining: Math.max(0, MONTHLY_AI_LIMIT - nextCount), monthKey };
    });

    const chosenModel = ALLOWED_MODELS.has(model) ? model : "gemini-3.5-flash-lite";

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const contents = Array.isArray(parts) && parts.length ? [...parts, prompt] : prompt;

      const response = await ai.models.generateContent({
        model: chosenModel,
        contents,
        config: {
          temperature: 0.25,
          ...(systemInstruction ? { systemInstruction } : {}),
          ...(responseSchema ? { responseMimeType: "application/json", responseSchema } : {})
        }
      });

      return {
        text: response.text,
        quota
      };
    } catch (err) {
      if (!isPlatformAdmin) {
        await usageRef.set(
          { count: admin.firestore.FieldValue.increment(-1) },
          { merge: true }
        ).catch(() => {});
      }
      throw new HttpsError("internal", err?.message || "AI generation failed.");
    }
  }
);
