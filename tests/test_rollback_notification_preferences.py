"""An older bot must not resume reminders a user already switched off."""
import io
from pathlib import Path
import tarfile

from database.models import NotificationPreference, User
from scripts.check_rollback_compatibility import safe_to_restore


async def test_rollback_preserves_notification_opt_out(tmp_path, session):
    root = Path(__file__).resolve().parents[1]
    old = tmp_path / "old.tar.gz"
    current = tmp_path / "current.tar.gz"
    for path in (old, current):
        with tarfile.open(path, "w:gz") as archive:
            for name in ("services/news.py", "services/navigation.py", "api/routers/profile.py"):
                archive.add(root / name, arcname=name)
            if path == current:
                archive.add(root / "services/notifier.py", arcname="services/notifier.py")
            else:
                partial = b'NOTIFICATION_PREFERENCE_CATEGORIES = ("tasks",)\n'
                item = tarfile.TarInfo("services/notifier.py")
                item.size = len(partial)
                archive.addfile(item, io.BytesIO(partial))

    assert await safe_to_restore(old)
    user = User(full_name="Учебный участник", role="participant")
    session.add(user)
    await session.flush()
    prefs = NotificationPreference(user_id=user.id)
    session.add(prefs)
    await session.commit()
    assert await safe_to_restore(old)
    for category in ("events", "tasks", "birthdays"):
        setattr(prefs, category, False)
        await session.commit()
        assert not await safe_to_restore(old)
        assert not await safe_to_restore(old, before_messaging_inventory=True)
        assert await safe_to_restore(current)
        setattr(prefs, category, True)
