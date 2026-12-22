from app.core.authorization import ROLE_PERMISSIONS, Permission
from app.models import MembershipRole


def test_baseline_roles_are_monotonic_and_owner_only_billing() -> None:
    assert ROLE_PERMISSIONS[MembershipRole.VIEWER] < ROLE_PERMISSIONS[MembershipRole.OPERATOR]
    assert ROLE_PERMISSIONS[MembershipRole.OPERATOR] < ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert ROLE_PERMISSIONS[MembershipRole.ADMIN] < ROLE_PERMISSIONS[MembershipRole.OWNER]
    assert Permission.BILLING_MANAGE not in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.BILLING_MANAGE in ROLE_PERMISSIONS[MembershipRole.OWNER]


def test_no_role_has_an_unknown_permission() -> None:
    known = frozenset(Permission)

    assert all(permissions <= known for permissions in ROLE_PERMISSIONS.values())
