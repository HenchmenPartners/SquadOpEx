const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

const resendApiKey = defineSecret("RESEND_API_KEY");

exports.sendBrandedPasswordReset = onCall(
  { region: "us-central1", secrets: [resendApiKey], timeoutSeconds: 30 },
  async (request) => {
    const rawEmail = String(request.data?.email || "").trim().toLowerCase();
    if (!rawEmail || !rawEmail.includes("@")) {
      throw new HttpsError("invalid-argument", "Valid email is required.");
    }

    const continueUrl =
      typeof request.data?.continueUrl === "string" &&
      request.data.continueUrl.startsWith("https://")
        ? request.data.continueUrl
        : "https://www.squadopex.com/index.html";

    // Generic response avoids leaking whether an account exists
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

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey.value()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: "SquadOpEx <noreply@squadopex.com>",
        to: [rawEmail],
        subject: "Reset your SquadOpEx password",
        html: `<p>Use this link to reset your SquadOpEx password: <a href="${resetLink}">Reset Password</a></p>`
      })
    });

    if (!resp.ok) {
      throw new HttpsError("internal", "Failed to send reset email.");
    }
    return { ok: true };
  }
);
