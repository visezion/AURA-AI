"""Celery application: Valkey broker, late acks, and the Beat schedule (ADR-005)."""

from celery import Celery

from app.core.config import get_settings

settings = get_settings()

celery_app = Celery("aura", broker=settings.broker_url, include=["app.worker.tasks"])
celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    enable_utc=True,
    task_ignore_result=True,
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    broker_connection_retry_on_startup=True,
    broker_transport_options={"visibility_timeout": settings.jobs_slot_ttl_seconds * 2},
    beat_schedule={
        "sweep-stale-jobs": {
            "task": "aura.sweep_jobs",
            "schedule": float(settings.jobs_sweep_interval_seconds),
        },
        "analytics-rollup": {"task": "aura.sweep_analytics", "schedule": 3600.0},
        "billing-grace-sweep": {"task": "aura.billing_grace_sweep", "schedule": 300.0},
        "collect-publication-metrics": {"task": "aura.sweep_metrics", "schedule": 900.0},
        "sync-engagement": {
            "task": "aura.sync_engagement",
            "schedule": float(settings.social_sync_interval_seconds),
        },
        "evaluate-experiments": {"task": "aura.sweep_experiments", "schedule": 900.0},
        "sweep-campaigns": {"task": "aura.sweep_campaigns", "schedule": 300.0},
        "purge-expired-audit-events": {"task": "aura.purge_audit", "schedule": 900.0},
        "probe-ai-provider-health": {"task": "aura.probe_provider_health", "schedule": 300.0},
        "provision-bundled-brain": {
            "task": "aura.provision_bundled_brain_sweep",
            "schedule": 600.0,
        },
        # Placeholder: domain schedules (analytics sync, usage rollups, retention) register here.
    },
)
