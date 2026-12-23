class EmailError(Exception):
    """Domain error mapped to ``{"detail": {"code": ...}}`` by the application handler."""

    def __init__(self, code: str, status_code: int = 409) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


def not_found(code: str = "not_found") -> EmailError:
    return EmailError(code, 404)
