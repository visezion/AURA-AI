from collections.abc import Awaitable

from fastapi import HTTPException

from app.core.authorization import AuthorizationDeniedError
from app.core.pagination import InvalidCursorError


class OpsError(Exception):
    def __init__(self, code: str, status: int = 400) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


def like_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


async def guard[T](awaitable: Awaitable[T]) -> T:
    try:
        return await awaitable
    except AuthorizationDeniedError as exc:
        raise HTTPException(403, detail={"code": "access_denied"}) from exc
    except InvalidCursorError as exc:
        raise HTTPException(422, detail={"code": "invalid_cursor"}) from exc
    except OpsError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from exc
