/**
 * Authority-first technical education drip scheduler.
 *
 * Strictly gated behind TOOLKIT_EMAIL_SENDING_ENABLED === "true" (default OFF)
 * so zero external marketing emails fire without explicit owner authorization.
 * Uses real FactoryLM Free Toolkit URLs (no placeholder Loom links) and injects
 * a signed one-click unsubscribe URL into every message.
 */

import { neon } from "@neondatabase/serverless";
import { sendEmail, DRIP_SCHEDULE } from "./mailer.js";
import { createUnsubscribeToken, ensureToolkitSubscriberSchema } from "../capabilities/toolkit-subscribe.js";

function sql() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) throw new Error("NEON_DATABASE_URL not set");
  return neon(url);
}

const BASE_URL = () => process.env.PUBLIC_URL || "https://factorylm.com";

export function isToolkitEmailSendingEnabled(): boolean {
  return process.env.TOOLKIT_EMAIL_SENDING_ENABLED === "true";
}

export async function processDripEmails(): Promise<void> {
  if (!isToolkitEmailSendingEnabled()) {
    console.log("[drip] TOOLKIT_EMAIL_SENDING_ENABLED is not 'true' — skipping external drip dispatch.");
    return;
  }

  const db = sql();
  await ensureToolkitSubscriberSchema();

  for (const drip of DRIP_SCHEDULE) {
    try {
      const tenants = await db`
        SELECT t.id, t.email, t.company, t.first_name, t.tier
        FROM plg_tenants t
        WHERE t.created_at::date = (CURRENT_DATE - ${drip.day}::int)::date
          AND NOT EXISTS (
            SELECT 1 FROM plg_drip_log d
            WHERE d.tenant_id = t.id AND d.template_name = ${drip.templateName}
          )
          AND NOT EXISTS (
            SELECT 1 FROM toolkit_subscribers ts
            WHERE lower(ts.email) = lower(t.email) AND ts.unsubscribed_at IS NOT NULL
          )`;

      for (const tenant of tenants) {
        if (drip.condition === "not_paid" && tenant.tier === "active") {
          continue;
        }

        const email = String(tenant.email);
        const firstName = tenant.first_name
          ? String(tenant.first_name)
          : email.split("@")[0];

        const base = BASE_URL();
        const unsubToken = createUnsubscribeToken(email);
        const unsubscribeUrl = `${base}/api/toolkit/unsubscribe?token=${encodeURIComponent(unsubToken)}`;
        const subject = drip.subject.replace("{{FIRST_NAME}}", firstName);

        const sent = await sendEmail({
          to: email,
          subject,
          templateName: drip.templateName,
          vars: {
            FIRST_NAME: firstName,
            COMPANY: String(tenant.company ?? ""),
            TOOLKIT_URL: `${base}/toolkit`,
            FLOWCHART_URL: `${base}/toolkit/flowchart`,
            FAULT_LOOKUP_URL: `${base}/toolkit/fault-lookup`,
            SWAP_URL: `${base}/swap`,
            MIRA_SIGNUP_URL: "https://app.factorylm.com/signup/",
            DEMO_URL: `${base}/demo`,
            UNSUBSCRIBE_URL: unsubscribeUrl,
          },
        });

        if (sent) {
          await db`
            INSERT INTO plg_drip_log (tenant_id, template_name, sent_at)
            VALUES (${tenant.id}, ${drip.templateName}, NOW())`;
        }
      }
    } catch (err) {
      console.error(`[drip] Error processing ${drip.templateName}:`, err);
    }
  }

  console.log("[drip] Daily drip processing complete");
}

export async function ensureDripSchema(): Promise<void> {
  const db = sql();
  await db`
    CREATE TABLE IF NOT EXISTS plg_drip_log (
      id            SERIAL PRIMARY KEY,
      tenant_id     TEXT NOT NULL REFERENCES plg_tenants(id),
      template_name TEXT NOT NULL,
      sent_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, template_name)
    )`;
}

export function startDripScheduler(): void {
  if (!isToolkitEmailSendingEnabled()) {
    console.log("[drip] Scheduler idle (TOOLKIT_EMAIL_SENDING_ENABLED != 'true').");
    return;
  }

  ensureDripSchema().catch((err) =>
    console.warn("[drip] Schema migration skipped:", err)
  );

  setTimeout(() => {
    processDripEmails().catch((err) =>
      console.error("[drip] Initial run failed:", err)
    );
  }, 10_000);

  setInterval(
    () => {
      processDripEmails().catch((err) =>
        console.error("[drip] Scheduled run failed:", err)
      );
    },
    24 * 60 * 60 * 1000
  );

  console.log("[drip] Scheduler started — runs daily");
}
