import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { parseCanonical } from "../publishing/syndicate";
import type { Db } from "@/db";
import { actions, emailMessages, leads, organizations, posts, products } from "@/db/schema";
import { audit } from "../audit";
import { authorize } from "../autonomy/authorize";
import { API_CHANNELS, channelConnector, loadConnector, markCredentialsRejected } from "../connectors/registry";
import { loadPostMedia, parsePostMedia } from "../connectors/media";
import { ConnectorError, type PublishMedia } from "../connectors/types";
import { PermanentError } from "../jobs/worker";
import { CHANNEL_RULES, evaluatePublish, extractNumericClaims } from "../policy";
import { NEWS_MAX } from "../shorts/ramp";
import { isNewsTopic, newsCore } from "../shorts/topic";
import { proposeAction, verifiedFactText } from "./framework";
import { resolveLocalTrackedLinks } from "../analytics";
import { errMessage, isPublicBase, publicBase } from "./util";


/** Channels that refuse a post without this kind of media. */
const MEDIA_KIND_REQUIRED: Partial<Record<string, "image" | "video">> = { tiktok: "video", youtube: "video", pinterest: "image" };

/** X charges per post (more with a link); every other supported channel is free. See connector-specs. */
export function estimatePostCostMicros(channel: string, body: string, config?: Record<string, unknown> | null): number {
  if (channel !== "x") return 0;
  const hasUrl = /https?:\/\/\S+/i.test(body);
  const linksOn = config?.includeLinks === true;
  return hasUrl && linksOn ? 200_000 : 15_000;
}

/** Recurring job: evaluates every due post against policy and proposes the publish action. */
export async function publishDue(db: Db): Promise<{ examined: number; proposed: number; manual: number; failed: number; waiting: number }> {
  const due = await db
    .select({ post: posts, org: organizations, product: products })
    .from(posts)
    .innerJoin(organizations, eq(organizations.id, posts.organizationId))
    .innerJoin(products, eq(products.id, posts.productId))
    .where(
      and(
        eq(posts.status, "scheduled"),
        lte(posts.scheduledAt, new Date()),
        // Paused/stopped organisations and posts already waiting on an action keep their status; leaving them out
        // stops them from filling the batch and starving later due posts.
        eq(organizations.paused, false),
        eq(organizations.emergencyStop, false),
        sql`not exists (select 1 from ${actions} a where a.idempotency_key = 'publish:post:' || ${posts.id} and a.status not in ('rejected', 'blocked', 'failed'))`,
      ),
    )
    .orderBy(posts.scheduledAt)
    .limit(50);

  const stats = { examined: due.length, proposed: 0, manual: 0, failed: 0, waiting: 0 };
  const verifiedCache = new Map<number, string>();

  for (const row of due) {
    try {
      await publishOne(row);
    } catch (err) {
      // One bad post must not abort the batch: it stays scheduled and is retried on the next tick.
      stats.failed++;
      console.error(`[publish.due] post ${row.post.id}: ${errMessage(err)}`);
    }
  }
  return stats;

  async function publishOne({ post, org, product }: (typeof due)[number]): Promise<void> {
    // Paused or stopped organizations keep their posts scheduled.
    if (org.paused || org.emergencyStop) {
      stats.waiting++;
      return;
    }
    const key = `publish:post:${post.id}`;
    const [prior] = await db.select({ id: actions.id, status: actions.status }).from(actions).where(and(eq(actions.idempotencyKey, key), eq(actions.organizationId, org.id)));
    if (prior) {
      if (prior.status === "rejected") {
        await db.update(posts).set({ status: "failed", lastError: "Rejected by a person." }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
        stats.failed++;
      } else if (prior.status === "blocked" || prior.status === "failed") {
        await db.update(posts).set({ status: "failed", lastError: `Action ${prior.status}.` }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
        stats.failed++;
      } else stats.waiting++;
      return;
    }

    // Without a public address, AURA's tracking links would be dead for readers: use the real target instead.
    if (!isPublicBase() && org.mode !== "safe_test") {
      const resolved = await resolveLocalTrackedLinks(db, org.id, post.body);
      if (resolved !== post.body) {
        await db.update(posts).set({ body: resolved }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
        post.body = resolved;
      }
    }

    let verified = verifiedCache.get(product.id);
    if (verified === undefined) {
      verified = await verifiedFactText(db, org.id, product);
      verifiedCache.set(product.id, verified);
    }
    const connector = await channelConnector(db, org.id, post.channel, post.productId);
    const recent = await db
      .select({ body: posts.body })
      .from(posts)
      .where(
        and(
          eq(posts.organizationId, org.id),
          eq(posts.productId, post.productId),
          eq(posts.channel, post.channel),
          inArray(posts.status, ["published", "simulated"]),
        ),
      )
      .orderBy(desc(posts.createdAt))
      .limit(20);
    const todayRows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(posts)
      .where(
        and(
          eq(posts.organizationId, org.id),
          eq(posts.productId, post.productId),
          eq(posts.channel, post.channel),
          sql`(${posts.status} = 'publishing' or (${posts.status} in ('published','simulated') and ${posts.publishedAt} >= date_trunc('day', now())))`,
        ),
      );
    const news = isNewsTopic(post.topic);
    const baseRules = CHANNEL_RULES[post.channel] ?? { maxLength: 2000, dailyLimit: 3 };
    // News Shorts have their own pace (the ramp, at most NEWS_MAX a day) and were checked against their news sources.
    const rules = news ? { ...baseRules, dailyLimit: NEWS_MAX } : baseRules;
    // Owner-set monthly cap (used for paid channels such as X).
    const monthlyCap = Number(connector?.config.monthlyCap ?? NaN);
    let capReached = false;
    if (connector && Number.isFinite(monthlyCap)) {
      const [m] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(posts)
        .where(
          and(
            eq(posts.organizationId, org.id),
            eq(posts.channel, post.channel),
            sql`${posts.status} in ('published','publishing') and coalesce(${posts.publishedAt}, now()) >= date_trunc('month', now())`,
          ),
        );
      capReached = Number(m?.n ?? 0) >= monthlyCap;
    }
    let policy = evaluatePublish(
      { mode: org.mode, paused: org.paused, emergencyStop: org.emergencyStop, autonomyLevel: org.autonomyLevel, zeroBudget: org.zeroBudget },
      {
        // News posts share their sources and disclosure lines, so only the story part is compared for repeats.
        text: news ? newsCore(parseCanonical(parsePostMedia(post.body).text).text) : parseCanonical(parsePostMedia(post.body).text).text,
        channel: post.channel,
        connectorOperational: !!connector,
        channelSupportsApi: API_CHANNELS.includes(post.channel),
        recentTexts: recent.map((r) => (news ? newsCore(parsePostMedia(r.body).text) : r.body)),
        postsToday: Number(todayRows[0]?.n ?? 0),
        monthlyCapReached: capReached,
        dailyLimit: rules.dailyLimit,
        // A republished article already passed the page fact check (facts, originality, compliance) before it went live.
        unverifiedClaims: post.topic.startsWith("syndicate:page:") || news
          ? []
          : extractNumericClaims(parsePostMedia(post.body).text).filter((c) => !verified!.includes(c.toLowerCase())),
        maxLength: rules.maxLength,
        estimatedCostMicros: estimatePostCostMicros(post.channel, post.body, connector?.config),
      },
    );

    // The owner's social_publishing policy (policies page) can hold or forbid automatic publishing.
    if (policy.decision === "allow") {
      const auth = await authorize(db, org, "social_publishing");
      if (auth.decision === "deny") policy = { decision: "deny", reasons: [...policy.reasons, ...auth.reasons] };
      else if (auth.decision === "approval") policy = { decision: "needs_approval", reasons: [...policy.reasons, ...auth.reasons] };
    }

    if (policy.decision === "manual") {
      await db.update(posts).set({ status: "manual", lastError: policy.reasons.join(" ") }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
      stats.manual++;
      return;
    }
    if (policy.decision === "deny") {
      await db.update(posts).set({ status: "failed", lastError: policy.reasons.join(" ") }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
      await audit(db, org.id, { type: "system", id: "publish.due" }, "post.denied", `post:${post.id}`, { reasons: policy.reasons });
      stats.failed++;
      return;
    }

    const claim =
      policy.decision === "needs_approval"
        ? null
        : await db
            .update(posts)
            .set({ status: "publishing" })
            .where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id), eq(posts.status, "scheduled")))
            .returning({ id: posts.id });
    if (policy.decision !== "needs_approval" && !claim?.length) return;
    try {
      await proposeAction(db, {
        organizationId: org.id,
        productId: post.productId,
        type: "publish_post",
        title: `Publish to ${post.channel}: ${post.body.replace(/\s+/g, " ").slice(0, 70)}`,
        payload: { postId: post.id },
        policy,
        idempotencyKey: key,
      });
      stats.proposed++;
    } catch (err) {
      if (claim?.length) await db.update(posts).set({ status: "scheduled" }).where(and(eq(posts.id, post.id), eq(posts.organizationId, org.id)));
      throw err;
    }
  }
}

async function setAction(db: Db, id: number, set: Partial<typeof actions.$inferInsert>) {
  await db.update(actions).set(set).where(eq(actions.id, id));
}

/** Executes an approved action. Success is only recorded after the provider answered. */
export async function executeAction(db: Db, actionId: number, signal?: AbortSignal): Promise<{ status: string }> {
  // Claim: approved (or executing, when a previous attempt was interrupted — executors are idempotent).
  const claimed = await db
    .update(actions)
    .set({ status: "executing" })
    .where(and(eq(actions.id, actionId), inArray(actions.status, ["approved", "executing"])))
    .returning();
  const action = claimed[0];
  if (!action) return { status: "skipped" };

  try {
    if (action.type === "publish_post") return await executePublish(db, action, signal);
    if (action.type === "send_email") return await executeEmail(db, action);
    await setAction(db, action.id, { status: "failed", error: `Unknown action type "${action.type}".` });
    throw new PermanentError(`Unknown action type "${action.type}".`);
  } catch (err) {
    if (err instanceof PermanentError) throw err;
    if (err instanceof ConnectorError && !err.retryable && !err.unknownOutcome) {
      await setAction(db, action.id, { status: "failed", error: err.message });
      throw new PermanentError(err.message);
    }
    // Retryable: leave the action approved so the job's next attempt can run it again.
    await setAction(db, action.id, { status: "approved", error: errMessage(err).slice(0, 500) });
    throw err;
  }
}

type ActionRow = typeof actions.$inferSelect;

async function executePublish(db: Db, action: ActionRow, signal?: AbortSignal): Promise<{ status: string }> {
  const postId = Number((action.payload as { postId?: unknown }).postId);
  const [post] = Number.isInteger(postId)
    ? await db.select().from(posts).where(and(eq(posts.id, postId), eq(posts.organizationId, action.organizationId)))
    : [];
  if (!post) {
    await setAction(db, action.id, { status: "failed", error: "Post not found." });
    throw new PermanentError("Post not found.");
  }

  if (action.payload.simulate) {
    await db
      .update(posts)
      .set({ status: "simulated", publishedAt: new Date(), externalUrl: null, lastError: null })
      .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
    await setAction(db, action.id, { status: "simulated", result: { simulated: true }, error: null });
    await audit(db, action.organizationId, { type: "agent", id: "publisher" }, "post.simulated", `post:${post.id}`);
    return { status: "simulated" };
  }

  if (post.externalId) {
    if (post.status !== "published") {
      await db.update(posts).set({ status: "published", publishedAt: post.publishedAt ?? new Date() }).where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
    }
    await setAction(db, action.id, { status: "done", result: { externalId: post.externalId, alreadyPublished: true }, error: null });
    return { status: "done" };
  }

  const row = await channelConnector(db, post.organizationId, post.channel, post.productId);
  const loaded = row ? await loadConnector(db, post.organizationId, row.id) : null;
  const connector = loaded?.publishing;
  if (!row || !connector) {
    await db
      .update(posts)
      .set({ status: "manual", lastError: "No working connection for this channel any more. Post it by hand or reconnect." })
      .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
    await setAction(db, action.id, { status: "manual", error: "No working connection." });
    return { status: "manual" };
  }

  const record = async (r: { externalId: string; url: string }, reconciled: boolean, mediaNote?: string) => {
    await db
      .update(posts)
      .set({ status: "published", externalId: r.externalId, externalUrl: r.url || null, publishedAt: new Date(), connectorId: row.id, lastError: null })
      .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
    let verified: boolean | null = null;
    try {
      if (connector.capabilities.metrics) verified = (await connector.getStatus(r.externalId)).exists;
    } catch {
      /* verification is best-effort; the publish itself already has a provider response */
    }
    await setAction(db, action.id, { status: "done", result: { externalId: r.externalId, url: r.url, verified, reconciled, ...(mediaNote ? { media: mediaNote } : {}) }, error: null });
    await audit(db, action.organizationId, { type: "agent", id: "publisher" }, "post.published", `post:${post.id}`, { externalId: r.externalId, reconciled, ...(mediaNote ? { media: mediaNote } : {}) });
    return { status: "done" };
  };

  // A previous attempt may have succeeded without us seeing the answer: look before publishing again.
  if (post.publishAttempts > 0 && connector.findByIdempotency) {
    const found = await connector.findByIdempotency(parseCanonical(parsePostMedia(post.body).text).text);
    if (found) return record(found, true);
  }
  await db
    .update(posts)
    .set({ status: "publishing", publishAttempts: sql`${posts.publishAttempts} + 1` })
    .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
  try {
    // Media comes from Creative Studio storage, referenced by [[image:<id>]] / [[video:<id>]] in the text or payload.assetId.
    // TikTok and YouTube need a video, Pinterest a picture and Instagram either: they cannot post without it. Every
    // other channel posts text-only when the media cannot be used.
    const parsed = parsePostMedia(post.body);
    const { text, canonicalUrl } = parseCanonical(parsed.text);
    let media: PublishMedia | undefined;
    let mediaNote: string | undefined;
    const payloadAsset = Number((action.payload as { assetId?: unknown }).assetId);
    const assetId = Number.isInteger(payloadAsset) && payloadAsset > 0 ? payloadAsset : parsed.assetId;
    if (assetId) {
      const only = MEDIA_KIND_REQUIRED[post.channel];
      if (only || post.channel === "instagram") media = await loadPostMedia(db, post.organizationId, assetId, only);
      else {
        try {
          media = await loadPostMedia(db, post.organizationId, assetId);
        } catch (e) {
          mediaNote = `Posted without media: ${errMessage(e)}`;
        }
      }
    }
    const result = await connector.publish(
      { text, idempotencyKey: `aura-post-${post.id}`, media, ...(canonicalUrl ? { canonicalUrl } : {}), ...(isNewsTopic(post.topic) ? { category: "news" as const } : {}) },
      signal,
    );
    const note = result.mediaNote ?? mediaNote;
    return await record(result, false, note);
  } catch (err) {
    const message = errMessage(err);
    if (err instanceof ConnectorError && err.unknownOutcome && !connector.findByIdempotency) {
      const why = `${message} AURA cannot check this channel for duplicates, so it will not retry: look at the account and press “I posted it” if it is there.`;
      await db.update(posts).set({ status: "failed", lastError: why.slice(0, 500) }).where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
      await setAction(db, action.id, { status: "failed", error: why.slice(0, 500) });
      throw new PermanentError(why);
    }
    if (err instanceof ConnectorError && !err.retryable && !err.unknownOutcome) {
      await db.update(posts).set({ status: "failed", lastError: message }).where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
      if (err.credentials) await markCredentialsRejected(db, post.organizationId, row.id, message);
    } else {
      await db.update(posts).set({ lastError: message.slice(0, 500) }).where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
    }
    throw err;
  }
}

async function executeEmail(db: Db, action: ActionRow): Promise<{ status: string }> {
  const emailId = Number((action.payload as { emailId?: unknown }).emailId);
  const [email] = Number.isInteger(emailId)
    ? await db.select().from(emailMessages).where(and(eq(emailMessages.id, emailId), eq(emailMessages.organizationId, action.organizationId)))
    : [];
  if (!email) {
    await setAction(db, action.id, { status: "failed", error: "Email not found." });
    throw new PermanentError("Email not found.");
  }
  if (email.status === "sent") {
    await setAction(db, action.id, { status: "done", result: { alreadySent: true }, error: null });
    return { status: "done" };
  }
  const [lead] = await db.select().from(leads).where(and(eq(leads.id, email.leadId), eq(leads.organizationId, action.organizationId)));
  if (!lead) {
    await setAction(db, action.id, { status: "failed", error: "Lead not found." });
    throw new PermanentError("Lead not found.");
  }

  if (action.payload.simulate) {
    await db.update(emailMessages).set({ status: "simulated", sentAt: new Date(), error: null }).where(eq(emailMessages.id, email.id));
    await setAction(db, action.id, { status: "simulated", result: { simulated: true }, error: null });
    await audit(db, action.organizationId, { type: "agent", id: "sales" }, "email.simulated", `email:${email.id}`);
    return { status: "simulated" };
  }

  // Consent can be withdrawn between proposal and execution.
  if (!lead.consent || ["unsubscribed", "disqualified"].includes(lead.status)) {
    await db.update(emailMessages).set({ status: "skipped", error: "Lead withdrew consent or is no longer eligible." }).where(eq(emailMessages.id, email.id));
    await setAction(db, action.id, { status: "blocked", error: "Lead is no longer eligible." });
    return { status: "blocked" };
  }

  // A real email must carry a working unsubscribe link: refuse while AURA has no public address.
  if (!isPublicBase()) {
    const reason = "Not sent: the unsubscribe link would only work on this computer. Set AURA_PUBLIC_URL to AURA's public address.";
    await db.update(emailMessages).set({ status: "skipped", error: reason }).where(eq(emailMessages.id, email.id));
    await setAction(db, action.id, { status: "blocked", error: reason });
    return { status: "blocked" };
  }

  const row = await channelConnector(db, action.organizationId, "email", lead.productId);
  const loaded = row ? await loadConnector(db, action.organizationId, row.id) : null;
  if (!loaded?.smtp) {
    await setAction(db, action.id, { status: "manual", error: "No working email connection." });
    return { status: "manual" };
  }
  try {
    const sent = await loaded.smtp.send({
      to: lead.email,
      subject: email.subject,
      text: email.body,
      unsubscribeUrl: `${publicBase()}/u/${lead.unsubscribeToken}`,
      idempotencyKey: email.idempotencyKey,
    });
    await db.update(emailMessages).set({ status: "sent", providerMessageId: sent.messageId, sentAt: new Date(), error: null }).where(eq(emailMessages.id, email.id));
    await db
      .update(leads)
      .set({ contactCount: sql`${leads.contactCount} + 1`, lastContactedAt: new Date(), status: "contacted" })
      .where(and(eq(leads.id, lead.id), eq(leads.organizationId, lead.organizationId)));
    await setAction(db, action.id, { status: "done", result: { messageId: sent.messageId }, error: null });
    await audit(db, action.organizationId, { type: "agent", id: "sales" }, "email.sent", `email:${email.id}`);
    return { status: "done" };
  } catch (err) {
    if (err instanceof ConnectorError && !err.retryable) {
      await db.update(emailMessages).set({ status: "failed", error: err.message }).where(eq(emailMessages.id, email.id));
    }
    throw err;
  }
}
