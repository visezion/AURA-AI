from functools import lru_cache

from redis.asyncio import Redis

from app.core.config import get_settings


@lru_cache
def get_cache() -> Redis:
    return Redis.from_url(get_settings().valkey_url, decode_responses=True)


async def close_cache() -> None:
    if get_cache.cache_info().currsize:
        await get_cache().aclose()
        get_cache.cache_clear()
