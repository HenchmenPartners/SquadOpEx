import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/12.0.0/firebase-functions.js";

/**
 * Calls the server-side `squadOpExAi` Cloud Function in `us-central1`.
 *
 * @param {Object} params
 * @param {Object} params.app - Initialized Firebase App instance.
 * @param {string} params.orgId - Active organization ID for tier/membership verification.
 * @param {string} params.feature - Feature tag for daily usage auditing.
 * @param {string} params.prompt - User/task prompt text.
 * @param {string} [params.systemInstruction] - Optional system prompt.
 * @param {Object|null} [params.responseSchema] - Optional JSON response schema.
 * @param {Array} [params.parts] - Optional multimodal/inlineData parts.
 * @param {string} [params.model] - Requested Gemini model (allowlisted on server).
 * @returns {Promise<{ text: string, quota?: { used: number, remaining: number, dayKey: string } }>}
 */
export async function callSquadOpExAI({
  app,
  orgId,
  feature,
  prompt,
  systemInstruction = "",
  responseSchema = null,
  parts = [],
  model = "gemini-3.5-flash-lite"
}) {
  if (!app) {
    throw new Error("Firebase app instance is required for AI calls.");
  }
  if (!orgId) {
    throw new Error("Not available on free tier");
  }

  const functions = getFunctions(app, "us-central1");
  const fn = httpsCallable(functions, "squadOpExAi");

  try {
    const res = await fn({
      orgId,
      feature,
      prompt,
      systemInstruction,
      responseSchema,
      parts,
      model
    });
    return res.data; // { text, quota: { used, remaining, dayKey } }
  } catch (err) {
    const code = String(err?.code || "");
    const msg = String(err?.message || "");
    if (msg.includes("Not available on free tier")) {
      throw new Error("Not available on free tier");
    }
    if (code === "functions/resource-exhausted" || msg.toLowerCase().includes("daily ai limit")) {
      throw new Error(msg || "Daily AI limit reached (5/5 pulls used today).");
    }
    if (code === "functions/unavailable") {
      throw new Error(msg || "AI is temporarily paused by platform admin.");
    }
    throw err;
  }
}
