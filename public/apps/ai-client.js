import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/12.0.0/firebase-functions.js";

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
    return res.data; // { text, quota: { used, remaining, monthKey } }
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("Not available on free tier")) {
      throw new Error("Not available on free tier");
    }
    throw err;
  }
}
