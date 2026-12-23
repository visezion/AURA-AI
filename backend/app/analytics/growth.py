# ruff: noqa: E501, S608 - long user-facing strings; SQL fragments are module constants
"""Executive growth summary: the acquisition funnel and business metrics for one workspace.

Computed only from events the platform recorded for the tenant. A metric that has no recorded
source is reported as ``not_tracked`` (with a one-line how-to), never as zero; a rate is reported
only when both the numerator and the denominator are real and the denominator is above zero.
Every metric carries its source, period and scope (product-filtered or workspace-wide).

Funnel stages that the data model does not record (trial, activated, paying, retained customers,
revenue) are listed explicitly as ``not_tracked``. Billing subscriptions belong to the tenant's
own AURA plan, not to the customers of the tenant's product, and are deliberately not used.
"""

from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics.insights import engagement_of
from app.analytics.rollup import aggregate_site_days, day_start
from app.analytics.service import AnalyticsError, _authorize, _require_product, resolve_range
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission
from app.core.tenancy import tenant_transaction

NOT_TRACKED_HOW_TO: dict[str, str] = {
    "trial_users": "Not recorded: AURA has no trial events for your product. Record trials as leads and move them to a stage you define.",
    "activated_users": "Not recorded: activation is defined by your product and AURA does not receive it; custom website events exist but are not mapped to a funnel stage.",
    "paying_customers": "Not recorded: mark a lead as won when it pays; payments from your own billing system are not imported.",
    "retained_customers": "Not recorded: no repeat-purchase or renewal events are collected for your product.",
    "revenue": "Not recorded: leads carry no deal value and no payment provider data for your product is connected.",
}


def _metric(
    key: str,
    label: str,
    group: str,
    *,
    value: float | None,
    source: str,
    status: str = "ok",
    unit: str = "count",
    basis: str = "period",
    scope: str = "product",
    note: str | None = None,
    how_to: str | None = None,
    certain: bool | None = None,
    period: tuple[date, date] | None = None,
) -> dict[str, Any]:
    return {
        "key": key,
        "label": label,
        "group": group,
        "status": status,
        "value": None if status != "ok" else value,
        "unit": unit,
        "source": source,
        "basis": basis,
        "period_from": period[0] if period and basis == "period" else None,
        "period_to": period[1] if period and basis == "period" else None,
        "scope": scope,
        "note": note,
        "how_to": how_to,
        "certain": certain,
    }


def _rate(
    key: str, label: str, num: dict[str, Any], den: dict[str, Any], note: str
) -> dict[str, Any]:
    ready = (
        num["status"] == "ok"
        and den["status"] == "ok"
        and num["value"] is not None
        and den["value"] is not None
        and den["value"] > 0
    )
    reason = None
    if not ready:
        reason = (
            "denominator_zero"
            if den["status"] == "ok" and den["value"] == 0
            else "source_not_tracked"
        )
    return {
        "key": key,
        "label": label,
        "numerator_key": num["key"],
        "denominator_key": den["key"],
        "status": "ok" if ready else "unavailable",
        "value": round(num["value"] / den["value"], 4) if ready else None,
        "reason": reason,
        "note": note,
    }


async def _scalar(session: AsyncSession, sql: str, params: dict[str, Any]) -> Any:
    return (await session.execute(text(sql), params)).scalar_one()


async def _site_traffic(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID | None,
    start: date,
    end: date,
) -> tuple[int, int, int]:
    """(sites, pageviews, visitors). Rolled-up days before the watermark, live days after it."""
    sites = (
        await session.execute(
            text(
                "SELECT id, rolled_up_through FROM analytics_sites WHERE tenant_id = :t "
                "AND workspace_id = :w AND (CAST(:p AS uuid) IS NULL OR product_id = :p)"
            ),
            {"t": tenant_id, "w": workspace_id, "p": product_id},
        )
    ).all()
    pageviews = visitors = 0
    for site in sites:
        watermark = (
            site.rolled_up_through.astimezone(UTC).date() if site.rolled_up_through else None
        )
        stored_end = (
            min(end, watermark - timedelta(days=1)) if watermark else start - timedelta(days=1)
        )
        if stored_end >= start:
            row = (
                await session.execute(
                    text(
                        "SELECT COALESCE(sum(pageviews), 0) AS pv, COALESCE(sum(visitors), 0) AS vi "
                        "FROM analytics_daily WHERE tenant_id = :t AND site_id = :s "
                        "AND day >= :a AND day <= :b"
                    ),
                    {"t": tenant_id, "s": site.id, "a": start, "b": stored_end},
                )
            ).one()
            pageviews += int(row.pv)
            visitors += int(row.vi)
        live_start = max(start, stored_end + timedelta(days=1))
        if live_start <= end:
            live = await aggregate_site_days(session, tenant_id, site.id, live_start, end)
            pageviews += sum(day.pageviews for day in live.values())
            visitors += sum(day.visitors for day in live.values())
    return len(sites), pageviews, visitors


async def growth_summary(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    date_from: date | None,
    date_to: date | None,
    product_id: UUID | None,
) -> dict[str, Any]:
    await _authorize(session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ)
    start, end = resolve_range(date_from, date_to)
    period = (start, end)
    lo, hi = day_start(start), day_start(end + timedelta(days=1))
    scope = {"t": tenant_id, "w": workspace_id, "p": product_id, "lo": lo, "hi": hi}
    ws_scope = "product" if product_id else "workspace"
    notes: list[str] = []
    metrics: list[dict[str, Any]] = []
    async with tenant_transaction(session, tenant_id, workspace_id):
        await _require_product(session, tenant_id, workspace_id, product_id)

        # ---- acquisition: website + tracked links --------------------------------------------
        sites, pageviews, visitors = await _site_traffic(
            session, tenant_id, workspace_id, product_id, start, end
        )
        site_missing = (
            None if sites else "Add a website under Analytics > Websites and install the snippet."
        )
        site_source = "analytics_daily + analytics_events (first-party, cookieless)"
        visitors_m = _metric(
            "website_visitors", "Website visitors", "acquisition",
            value=visitors, source=site_source, period=period,
            status="ok" if sites else "not_tracked", how_to=site_missing,
            note="Sum of daily unique visitors; a person visiting on two days counts twice.",
        )  # fmt: skip
        metrics.append(visitors_m)
        metrics.append(
            _metric(
                "website_pageviews",
                "Pageviews",
                "acquisition",
                value=pageviews,
                source=site_source,
                period=period,
                status="ok" if sites else "not_tracked",
                how_to=site_missing,
            )  # fmt: skip
        )
        links = await _scalar(
            session,
            "SELECT count(*) FROM tracked_links WHERE tenant_id = :t AND workspace_id = :w "
            "AND (CAST(:p AS uuid) IS NULL OR product_id = :p)",
            scope,
        )
        clicks = await _scalar(
            session,
            "SELECT COALESCE(sum(clicks), 0) FROM analytics_attribution_daily "
            "WHERE tenant_id = :t AND workspace_id = :w AND kind = 'link' AND day >= :a "
            "AND day <= :b AND (CAST(:p AS uuid) IS NULL OR product_id = :p)",
            {**scope, "a": start, "b": end},
        )
        metrics.append(
            _metric(
                "tracked_link_clicks",
                "Tracked-link clicks",
                "acquisition",
                value=int(clicks),
                source="analytics_attribution_daily (hourly rollup)",
                period=period,
                status="ok" if links else "not_tracked",
                how_to=None if links else "Create a tracked link under Analytics > Tracked links.",
            )  # fmt: skip
        )

        # ---- interest and leads ---------------------------------------------------------------
        # Self-signups: contacts that came through a signup form and granted consent in the period.
        prospect_filter = (
            "AND EXISTS (SELECT 1 FROM email_tokens et JOIN signup_forms f ON f.id = et.form_id "
            "AND f.tenant_id = et.tenant_id WHERE et.tenant_id = c.tenant_id "
            "AND et.contact_id = c.id AND f.product_id = :p)"
            if product_id
            else ""
        )
        prospects_sql = (
            "SELECT count(DISTINCT c.id) FROM contacts c JOIN consents k ON k.tenant_id = c.tenant_id "
            "AND k.workspace_id = c.workspace_id AND k.contact_id = c.id AND k.status = 'granted' "
            "WHERE c.tenant_id = :t AND c.workspace_id = :w AND c.source = 'signup_form' "
            f"{prospect_filter}"
        )
        prospects = await _scalar(
            session, prospects_sql + " AND k.created_at >= :lo AND k.created_at < :hi", scope
        )
        prospects_ever = await _scalar(session, prospects_sql, scope)
        metrics.append(
            _metric(
                "interested_prospects",
                "Interested prospects (email signups)",
                "funnel",
                value=int(prospects),
                source="contacts + consents (signup forms, granted consent)",
                period=period,
                status="ok" if prospects_ever else "not_tracked",
                how_to=None
                if prospects_ever
                else "Create a signup form under Leads > Email and embed it on your site.",
            )  # fmt: skip
        )
        lead_scope = (
            "FROM leads WHERE tenant_id = :t AND workspace_id = :w "
            "AND (CAST(:p AS uuid) IS NULL OR product_id = :p)"
        )
        leads_ever = await _scalar(session, f"SELECT count(*) {lead_scope}", scope)  # noqa: S608
        stages = {
            row.stage: int(row.n)
            for row in await session.execute(
                text(
                    f"SELECT stage, count(*) AS n {lead_scope} "  # noqa: S608
                    "AND created_at >= :lo AND created_at < :hi GROUP BY stage"
                ),
                scope,
            )
        }
        lead_how = (
            None
            if leads_ever
            else "Add leads from consented contacts under Leads and move them through the stages."
        )
        lead_status = "ok" if leads_ever else "not_tracked"
        lead_note = "Leads created in the period, counted by their current stage."
        leads_m = _metric(
            "leads", "Leads", "funnel", value=sum(stages.values()), source="leads",
            period=period, status=lead_status, how_to=lead_how, note=lead_note,
        )  # fmt: skip
        qualified_m = _metric(
            "qualified_leads", "Qualified leads", "funnel",
            value=sum(stages.get(s, 0) for s in ("qualified", "contacted", "won")),
            source="leads (stage qualified, contacted or won)", period=period,
            status=lead_status, how_to=lead_how,
            note="Leads currently qualified, contacted or won; 'lost' is excluded because the stage it was lost from is not recorded.",
        )  # fmt: skip
        won_m = _metric(
            "customers_won", "Customers won", "funnel", value=stages.get("won", 0),
            source="leads (stage won)", period=period, status=lead_status, how_to=lead_how,
            note="Leads you marked won. This is the only customer signal AURA records.",
        )  # fmt: skip
        metrics += [leads_m, qualified_m, won_m]
        for key, label in (
            ("trial_users", "Trial users"),
            ("activated_users", "Activated users"),
            ("paying_customers", "Paying customers"),
            ("retained_customers", "Retained customers"),
        ):
            metrics.append(
                _metric(
                    key,
                    label,
                    "funnel",
                    value=None,
                    source="none",
                    status="not_tracked",
                    how_to=NOT_TRACKED_HOW_TO[key],
                )  # fmt: skip
            )
        metrics.append(
            _metric(
                "revenue",
                "Revenue",
                "revenue",
                value=None,
                source="none",
                unit="usd",
                status="not_tracked",
                how_to=NOT_TRACKED_HOW_TO["revenue"],
            )  # fmt: skip
        )

        # ---- marketing activity ---------------------------------------------------------------
        campaigns = await _scalar(
            session,
            "SELECT count(*) FROM campaigns WHERE tenant_id = :t AND workspace_id = :w "
            "AND status = 'active' AND (CAST(:p AS uuid) IS NULL OR product_id = :p)",
            scope,
        )
        metrics.append(
            _metric(
                "active_campaigns",
                "Active campaigns",
                "activity",
                value=int(campaigns),
                source="campaigns (status active, as of now)",
                basis="snapshot",
                scope=ws_scope,
            )  # fmt: skip
        )
        pub_rows = (
            await session.execute(
                text(
                    "SELECT cc.provider, p.id, o.metrics FROM publications p "
                    "JOIN channel_connections cc ON cc.tenant_id = p.tenant_id "
                    "AND cc.id = p.channel_connection_id "
                    "LEFT JOIN LATERAL (SELECT metrics FROM metric_observations m "
                    "WHERE m.tenant_id = p.tenant_id AND m.publication_id = p.id "
                    "ORDER BY m.collected_at DESC LIMIT 1) o ON true "
                    "WHERE p.tenant_id = :t AND p.workspace_id = :w AND p.status = 'published' "
                    "AND p.published_at >= :lo AND p.published_at < :hi LIMIT 5000"
                ),
                scope,
            )
        ).all()
        channels: dict[str, dict[str, Any]] = defaultdict(
            lambda: {"published": 0, "observed": 0, "engagement_total": 0}
        )
        for row in pub_rows:
            entry = channels[row.provider]
            entry["published"] += 1
            engagement = engagement_of(row.metrics) if row.metrics else None
            if engagement is not None:
                entry["observed"] += 1
                entry["engagement_total"] += engagement
        metrics.append(
            _metric(
                "publications_published",
                "Posts published",
                "activity",
                value=len(pub_rows),
                source="publications (status published)",
                period=period,
                scope="workspace",
                note="Publications are not product-scoped; always workspace-wide.",
            )  # fmt: skip
        )
        if product_id:
            notes.append(
                "Posts, channels and AI usage are workspace-wide: those records are not tied to a product."
            )

        # ---- AI usage and agent runs -----------------------------------------------------------
        ai = (
            await session.execute(
                text(
                    "SELECT count(*) AS n, "
                    "count(*) FILTER (WHERE outcome = 'succeeded') AS ok, "
                    "count(*) FILTER (WHERE outcome = 'failed') AS failed, "
                    "count(*) FILTER (WHERE outcome = 'blocked') AS blocked, "
                    "COALESCE(sum(input_tokens), 0) AS tin, COALESCE(sum(output_tokens), 0) AS tout, "
                    "sum(cost_estimate_usd) AS cost, "
                    "bool_and(cost_certain AND cost_estimate_usd IS NOT NULL) AS certain "
                    "FROM ai_requests WHERE tenant_id = :t AND workspace_id = :w "
                    "AND created_at >= :lo AND created_at < :hi"
                ),
                scope,
            )
        ).one()
        ai_src = "ai_requests"
        metrics.append(_metric("ai_requests", "AI requests", "ai", value=int(ai.n), source=ai_src,
                               period=period, scope="workspace"))  # fmt: skip
        metrics.append(_metric("ai_tokens_in", "AI input tokens", "ai", value=int(ai.tin),
                               source=ai_src, period=period, scope="workspace"))  # fmt: skip
        metrics.append(_metric("ai_tokens_out", "AI output tokens", "ai", value=int(ai.tout),
                               source=ai_src, period=period, scope="workspace"))  # fmt: skip
        metrics.append(
            _metric(
                "ai_cost_estimate_usd",
                "AI cost estimate",
                "ai",
                value=float(ai.cost) if ai.cost is not None else None,
                unit="usd",
                source=ai_src,
                period=period,
                scope="workspace",
                status="ok" if ai.cost is not None else "unavailable",
                certain=bool(ai.certain) if ai.n else None,
                note="Estimate from the provider catalog; not an invoice."
                if ai.cost is not None
                else "No priced AI requests in the period.",
            )  # fmt: skip
        )
        runs = {
            row.status: int(row.n)
            for row in await session.execute(
                text(
                    "SELECT status, count(*) AS n FROM agent_runs WHERE tenant_id = :t "
                    "AND workspace_id = :w AND created_at >= :lo AND created_at < :hi "
                    "AND (CAST(:p AS uuid) IS NULL OR product_id = :p) GROUP BY status"
                ),
                scope,
            )
        }
        for outcome in ("succeeded", "failed", "blocked"):
            metrics.append(
                _metric(
                    f"agent_runs_{outcome}",
                    f"Agent runs {outcome}",
                    "ai",
                    value=runs.get(outcome, 0),
                    source="agent_runs",
                    period=period,
                    scope=ws_scope,
                )  # fmt: skip
            )

    by_key = {m["key"]: m for m in metrics}
    rates = [
        _rate("signup_rate", "Visitors to signups", by_key["interested_prospects"],
              by_key["website_visitors"],
              "Signups divided by summed daily visitors."),
        _rate("qualification_rate", "Leads qualified", by_key["qualified_leads"],
              by_key["leads"], "Qualified, contacted or won leads over all leads created."),
        _rate("win_rate", "Leads won", by_key["customers_won"], by_key["leads"],
              "Won leads over all leads created in the period."),
    ]  # fmt: skip
    return {
        "product_id": product_id,
        "period_from": start,
        "period_to": end,
        "generated_at": datetime.now(UTC),
        "metrics": metrics,
        "rates": rates,
        "channels": [
            {
                "channel": name,
                "published": data["published"],
                "observed": data["observed"],
                "engagement_total": data["engagement_total"] if data["observed"] else None,
                "engagement_per_post": round(data["engagement_total"] / data["observed"], 2)
                if data["observed"]
                else None,
            }
            for name, data in sorted(channels.items())
        ],
        "notes": [
            "Only recorded data is shown. 'Not tracked' means AURA has no recorded source for it; it is never shown as zero.",
            *notes,
        ],
    }


__all__ = ["AnalyticsError", "growth_summary"]
