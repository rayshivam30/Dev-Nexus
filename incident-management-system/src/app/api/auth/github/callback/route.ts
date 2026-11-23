import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/api-utils";
import { verifyToken } from "@/lib/jwt";
import { logger } from "@/lib/logger";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const installationId = searchParams.get("installation_id");
  const state = searchParams.get("state");
  // GitHub returns to the public callback host configured on the GitHub App.
  // Reverse proxies can make req.nextUrl appear to use their internal HTTP
  // connection, so prefer a valid public HTTPS app URL, then trusted proxy
  // forwarding headers, and finally the request URL.
  const configuredBaseUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const requestHost = forwardedHost || req.headers.get("host");
  const forwardedBaseUrl = forwardedProto === "https" && requestHost
    ? `https://${requestHost}`
    : undefined;
  const baseUrl = configuredBaseUrl?.startsWith("https://")
    ? configuredBaseUrl
    : forwardedBaseUrl || req.nextUrl.origin;

  // Validate the externally visible callback URL before redirecting or posting
  // a message back to the opener.
  try {
    const parsed = new URL(baseUrl);
    if (process.env.NODE_ENV === "production" && parsed.protocol !== "https:") {
      logger.error({ baseUrl }, "GitHub callback: baseUrl must use HTTPS in production");
      return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
    }
  } catch {
    logger.error({ baseUrl }, "GitHub callback: invalid baseUrl");
    return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
  }

  if (!installationId || !state) {
    return NextResponse.redirect(
      `${baseUrl}/dashboard/admin?error=github_missing_data`
    );
  }

  const currentUser = await getCurrentUser();
  const statePayload = await verifyToken(state);
  if (
    !currentUser ||
    currentUser.role !== "ADMIN" ||
    !statePayload ||
    statePayload.userId !== currentUser.userId ||
    statePayload.orgId !== currentUser.orgId ||
    !statePayload.projectId
  ) {
    return NextResponse.redirect(
      `${baseUrl}/dashboard/admin?error=github_invalid_state`
    );
  }

  try {
    const updated = await prisma.project.updateMany({
      where: {
        id: statePayload.projectId,
        orgId: currentUser.orgId,
      },
      data: {
        githubInstallationId: installationId,
      },
    });

    if (updated.count !== 1) {
      return NextResponse.redirect(
        `${baseUrl}/dashboard/admin?error=github_project_not_found`
      );
    }

    const safeOrigin = JSON.stringify(new URL(baseUrl).origin);
    const safeProjectId = JSON.stringify(statePayload.projectId);
    const successHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <title>GitHub Connected</title>
        <style>
          body { background:#0b0b0c; color:#fff; font-family:Arial,sans-serif; display:flex; align-items:center; justify-content:center; height:100vh; margin:0; text-align:center; }
          main { max-width:420px; padding:40px; border:1px solid #27272a; border-radius:16px; }
          p { color:#a1a1aa; line-height:1.5; }
          button { padding:12px 20px; border:0; border-radius:8px; cursor:pointer; }
        </style>
      </head>
      <body>
        <main>
          <h1>GitHub Connected</h1>
          <p>The installation is now linked to your DevNexus project.</p>
          <button onclick="window.close()">Close Window</button>
        </main>
        <script>
          const targetOrigin = ${safeOrigin};
          const channel = new BroadcastChannel("devnexus-github");
          channel.postMessage({ type: "GITHUB_LINKED", projectId: ${safeProjectId} });
          channel.close();
          if (window.opener) {
            window.opener.postMessage(
              { type: "GITHUB_LINKED", projectId: ${safeProjectId} },
              targetOrigin
            );
          }
          setTimeout(function () { window.close(); }, 3500);
        </script>
      </body>
      </html>
    `;

    return new NextResponse(successHtml, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    logger.error({ err: error }, "GitHub Callback Error");
    return NextResponse.redirect(
      `${baseUrl}/dashboard/admin?error=github_callback_failed`
    );
  }
}
