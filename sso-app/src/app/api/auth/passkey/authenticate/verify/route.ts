import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import {
  getLoginSession,
  updateLoginSession,
  verifyPasskeyAuthentication,
  recordFailedAttempt,
  logLogin,
} from "@/lib/auth";
import { getClientIp } from "@/lib/ip";
import { rateLimitLogin } from "@/lib/rate-limit";
import { completeLogin, guardCredentialAttempt } from "@/lib/login-flow";
import { N_ } from "@/lib/i18n/core";

const PASSKEY_FAILED = N_("Passkey-Verifizierung fehlgeschlagen");

/**
 * Verify passkey authentication response.
 *
 * POST /api/auth/passkey/authenticate/verify
 * Body: { loginToken: string, credential: AuthenticationResponseJSON }
 */
export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    const userAgent = request.headers.get("user-agent") ?? undefined;

    const rl = rateLimitLogin(ip);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Zu viele Anmeldeversuche. Bitte warte.", retryAfter: Math.ceil((rl.resetAt - Date.now()) / 1000) },
        { status: 429 }
      );
    }

    const body = await request.json().catch(() => null);
    const loginToken = typeof body?.loginToken === "string" ? body.loginToken.slice(0, 128) : null;
    const credential = body?.credential;
    if (!loginToken || !credential || typeof credential !== "object" || typeof credential.id !== "string") {
      return NextResponse.json({ error: "Ungültige Anfrage" }, { status: 400 });
    }

    const loginSession = await getLoginSession(loginToken);
    if (!loginSession?.challenge) {
      return NextResponse.json({ error: "Ungültige Sitzung" }, { status: 400 });
    }

    // The challenge is single-use: claim it atomically, so a (failed or successful) attempt can't be replayed
    const claimed = await db.loginSession.updateMany({
      where: { token: loginSession.token, challenge: loginSession.challenge },
      data: { challenge: null },
    });
    if (claimed.count !== 1) {
      return NextResponse.json({ error: "Ungültige Sitzung" }, { status: 400 });
    }

    // Sign-in without a username: the discoverable passkey names the account. Only for sessions started
    // that way – a session of an unknown typed username must keep failing, or it would reveal that the
    // username doesn't exist.
    if (!loginSession.userId && loginSession.step === "PASSKEY_DISCOVER") {
      const owner = await db.passkey.findUnique({ where: { credentialId: credential.id }, select: { userId: true } });
      if (!owner) return NextResponse.json({ error: PASSKEY_FAILED }, { status: 401 });
      await updateLoginSession(loginSession.token, { userId: owner.userId });
      loginSession.userId = owner.userId;
    }

    // Session of an unknown username: fail exactly like a wrong passkey
    if (!loginSession.userId) {
      return NextResponse.json({ error: PASSKEY_FAILED }, { status: 401 });
    }

    const blocked = await guardCredentialAttempt(loginSession.userId, ip, userAgent, PASSKEY_FAILED);
    if (blocked) return blocked;

    const user = await db.user.findUnique({
      where: { id: loginSession.userId },
      select: { id: true, username: true, email: true, isMaster: true, forcePasswordChange: true, sessionDurationHours: true },
    });
    if (!user) {
      return NextResponse.json({ error: "Nutzer nicht gefunden" }, { status: 400 });
    }

    // The passkey must belong to the account that is being logged into
    const result = await verifyPasskeyAuthentication(credential, loginSession.challenge, credential.id, user.id);

    if (!result.ok) {
      await recordFailedAttempt(user.id);
      await logLogin(
        user.id,
        ip,
        userAgent,
        false,
        "PASSKEY",
        result.reason === "wrong_owner" ? "passkey_wrong_owner" : "passkey_verification_failed"
      );
      return NextResponse.json({ error: PASSKEY_FAILED }, { status: 401 });
    }

    return await completeLogin(loginSession, user, ip, userAgent, "PASSKEY");
  } catch (error) {
    console.error("[PASSKEY AUTH VERIFY ERROR]", error instanceof Error ? error.message : "unbekannter Fehler");
    return NextResponse.json({ error: "Verifizierung fehlgeschlagen" }, { status: 500 });
  }
}
