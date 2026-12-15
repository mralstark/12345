"""Схема данных волны 1 (см. ТЗ §15).

Все денежные суммы — целые копейки (int), как в боте-доноре.
Роли и статусы хранятся строками: их немного, они читаемы в дампе БД,
и добавление новых ролей в следующих волнах не потребует миграции типа.
"""

from datetime import date as date_
from datetime import datetime
from datetime import time as time_

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    Text,
    Time,
    UniqueConstraint,
    func,
    false,
    true,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship, validates

from utils.university_names import university_key

from database.protected_fields import protected
from database.base import Base
from database import messaging_models  # noqa: F401 — include domain tables in Base.metadata
from database import messaging_lifecycle  # noqa: F401 — install grants alongside their tables


class DataEncryptionState(Base):
    __tablename__ = "data_encryption_state"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    key_id: Mapped[str] = mapped_column(String(32))
    schema_hash: Mapped[str] = mapped_column(String(64))
    canary: Mapped[str] = mapped_column(Text)


class FundingPlan(Base):
    """Monthly funding allocation. NULL region is the shared department budget."""
    __tablename__ = "funding_plans"
    __table_args__ = (
        UniqueConstraint("month", "region_id", name="uq_funding_region_month"),
        Index("uq_funding_department_month", "month", unique=True,
              sqlite_where=text("region_id IS NULL"), postgresql_where=text("region_id IS NULL")),
        CheckConstraint("amount >= 0 AND amount <= 2147483647", name="ck_funding_plan_amount"),
        CheckConstraint("revision > 0", name="ck_funding_plan_revision"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    month: Mapped[date_] = mapped_column(Date, index=True)
    region_id: Mapped[int | None] = mapped_column(ForeignKey("regions.id"), nullable=True, index=True)
    amount: Mapped[int] = mapped_column(BigInteger)
    note: Mapped[str | None] = mapped_column(protected("funding_plans", "note"), nullable=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    updated_by_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class FundingEntry(Base):
    """Append-only issuance ledger; corrections are separate cancellation entries."""
    __tablename__ = "funding_entries"
    __table_args__ = (
        UniqueConstraint("created_by_id", "request_id", name="uq_funding_request"),
        UniqueConstraint("cancels_id", name="uq_funding_cancel"),
        CheckConstraint("amount > 0 AND amount <= 2147483647", name="ck_funding_entry_amount"),
        CheckConstraint("(kind = 'issue' AND cancels_id IS NULL) OR (kind = 'cancel' AND cancels_id IS NOT NULL)", name="ck_funding_entry_kind"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    plan_id: Mapped[int] = mapped_column(ForeignKey("funding_plans.id"), index=True)
    kind: Mapped[str] = mapped_column(String(8), default="issue")
    cancels_id: Mapped[int | None] = mapped_column(ForeignKey("funding_entries.id"), nullable=True)
    amount: Mapped[int] = mapped_column(BigInteger)
    date: Mapped[date_] = mapped_column(Date, index=True)
    comment: Mapped[str] = mapped_column(protected("funding_entries", "comment"))
    created_by_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    request_id: Mapped[str] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class FundingPlanAudit(Base):
    __tablename__ = "funding_plan_audits"
    __table_args__ = (UniqueConstraint("plan_id", "revision", name="uq_funding_audit_revision"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    plan_id: Mapped[int] = mapped_column(ForeignKey("funding_plans.id"), index=True)
    revision: Mapped[int] = mapped_column(Integer)
    actor_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    payload: Mapped[str] = mapped_column(protected("funding_plan_audits", "payload"))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class ExternalIdentity(Base):
    """An explicitly linked provider identity; never matched by name/phone."""
    __tablename__ = "external_identities"
    __table_args__ = (UniqueConstraint("provider", "subject"), UniqueConstraint("provider", "user_id"))
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider: Mapped[str] = mapped_column(String(16), default="vk", server_default="vk")
    subject: Mapped[str] = mapped_column(protected("external_identities", "subject"))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    full_name: Mapped[str] = mapped_column(protected("external_identities", "full_name"), default="")
    verified_phone: Mapped[str | None] = mapped_column(protected("external_identities", "verified_phone"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class OAuthLoginAttempt(Base):
    __tablename__ = "oauth_login_attempts"
    state_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    binding_hash: Mapped[str] = mapped_column(String(64))
    code_verifier: Mapped[str] = mapped_column(protected("oauth_login_attempts", "code_verifier"))
    purpose: Mapped[str] = mapped_column(String(16))
    return_article_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True)
    expires_at: Mapped[int] = mapped_column(BigInteger, index=True)


class BrowserSession(Base):
    __tablename__ = "browser_sessions"

    secret_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    grant_hash: Mapped[str | None] = mapped_column(String(64), unique=True, nullable=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True)
    external_identity_id: Mapped[int | None] = mapped_column(ForeignKey("external_identities.id", ondelete="CASCADE"), nullable=True, index=True)
    code: Mapped[str] = mapped_column(protected("browser_sessions", "code"))
    expires_at: Mapped[int] = mapped_column(BigInteger, index=True)


# --- Роли (ТЗ §3) -----------------------------------------------------------
ROLE_SUPERUSER = "superuser"
ROLE_FEDERAL = "federal"
ROLE_COORDINATOR = "coordinator"
ROLE_LEADER = "leader"
# Руководитель вузовской ячейки — на уровень ниже руководителя региона,
# отвечает за свой вуз внутри региона (не отдельная организационная волна,
# а сужение того же региона до одной ячейки — см. utils/access.py).
ROLE_CELL_LEADER = "cell_leader"
# Личный кабинет без управленческих прав — роль, которую получает каждый,
# кто прошёл саморегистрацию (services/applications.py::approve_application).
# Намеренно не входит в SUPERVISOR_ROLES и не упомянута ни в одной ветке
# utils/access.py — не совпав ни с одним if/elif, получает пустой доступ
# по умолчанию.
ROLE_PARTICIPANT = "participant"

ROLE_LABELS = {
    ROLE_SUPERUSER: "Технический superuser",
    ROLE_FEDERAL: "Федеральный координатор",
    ROLE_COORDINATOR: "Координатор регионов",
    ROLE_LEADER: "Руководитель регионального отделения",
    ROLE_CELL_LEADER: "Руководитель вузовской ячейки",
    ROLE_PARTICIPANT: "Участник Братства",
}

# Роли, которые видят несколько регионов и могут рассылать/ставить задачи вниз.
SUPERVISOR_ROLES = (ROLE_SUPERUSER, ROLE_FEDERAL, ROLE_COORDINATOR)

# --- Статусы состава (ТЗ §6) ------------------------------------------------
MEMBER_STATUS_ACTIVIST = "activist"
MEMBER_STATUS_MEMBER = "member"
MEMBER_STATUS_ALUMNI = "alumni"

# Значение в базе осталось "activist" — переименование чисто словесное, и
# переписывать ради него все записи не за чем. Видит человек «Корпорант».
MEMBER_STATUS_LABELS = {
    MEMBER_STATUS_ACTIVIST: "Корпорант",
    MEMBER_STATUS_MEMBER: "Член Братства",
    MEMBER_STATUS_ALUMNI: "Выпускник",
}

# --- Уровень обучения (форма регистрации, план «Снизу вверх») ---------------
EDUCATION_LEVEL_BACHELOR = "bachelor"
EDUCATION_LEVEL_MASTER = "master"
EDUCATION_LEVEL_POSTGRADUATE = "postgraduate"
EDUCATION_LEVEL_RESIDENCY = "residency"

EDUCATION_LEVEL_LABELS = {
    EDUCATION_LEVEL_BACHELOR: "Бакалавриат",
    EDUCATION_LEVEL_MASTER: "Магистратура",
    EDUCATION_LEVEL_POSTGRADUATE: "Аспирантура",
    EDUCATION_LEVEL_RESIDENCY: "Ординатура",
}

# --- Статусы мероприятий (ТЗ §8) --------------------------------------------
EVENT_STATUS_PLANNED = "planned"
EVENT_STATUS_DONE = "done"
EVENT_STATUS_CANCELLED = "cancelled"

# Задача мероприятия говорит на языке задач, а не мероприятий: «Запланировано»
# — это про событие в календаре, а не про работу, которую кто-то делает.
# Значения в базе остались прежними (planned/done/cancelled), меняются только
# подписи; in_progress добавлен — без него человек не мог сказать, что взялся.
EVENT_TASK_STATUS_LABELS = {
    "planned": "Новая",
    "in_progress": "В работе",
    "done": "Выполнена",
    "cancelled": "Отменена",
}

EVENT_STATUS_LABELS = {
    EVENT_STATUS_PLANNED: "Запланировано",
    EVENT_STATUS_DONE: "Проведено",
    EVENT_STATUS_CANCELLED: "Отменено",
}

# --- Статусы задач (ТЗ §10.2) -----------------------------------------------
TASK_STATUS_NEW = "new"
TASK_STATUS_IN_PROGRESS = "in_progress"
TASK_STATUS_REVIEW = "review"
TASK_STATUS_DONE = "done"
TASK_STATUS_OVERDUE = "overdue"

TASK_STATUS_LABELS = {
    TASK_STATUS_NEW: "Новая",
    TASK_STATUS_IN_PROGRESS: "В работе",
    TASK_STATUS_REVIEW: "На проверке",
    TASK_STATUS_DONE: "Выполнена",
    TASK_STATUS_OVERDUE: "Просрочена",
}

# Задачи, по которым дедлайн ещё имеет смысл отслеживать.
TASK_STATUSES_OPEN = (TASK_STATUS_NEW, TASK_STATUS_IN_PROGRESS, TASK_STATUS_REVIEW)

# --- Состояния заявки на вступление (публичная саморегистрация) ------------
APPLICATION_STATE_PENDING = "pending"
APPLICATION_STATE_APPROVED = "approved"
APPLICATION_STATE_REJECTED = "rejected"

APPLICATION_STATE_LABELS = {
    APPLICATION_STATE_PENDING: "На рассмотрении",
    APPLICATION_STATE_APPROVED: "Одобрена",
    APPLICATION_STATE_REJECTED: "Отклонена",
}


class TelegramPhoneVerification(Base):
    """Номер, которым владеет Telegram-пользователь.

    Запись создаётся только из сообщения contact, где Telegram подтвердил,
    что contact.user_id совпадает с отправителем. Поле используется до
    создания кабинета и не заменяет подписанную авторизацию Mini App.
    """

    __tablename__ = "telegram_phone_verifications"

    telegram_id: Mapped[int] = mapped_column(protected("telegram_phone_verifications", "telegram_id"), primary_key=True)
    phone: Mapped[str] = mapped_column(protected("telegram_phone_verifications", "phone"), nullable=False)
    verified_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())


class User(Base):
    """Человек с ролью в системе. telegram_id появляется только через
    саморегистрацию (services/applications.py::approve_application) —
    управленческая роль назначается уже существующему аккаунту, никогда не
    создаёт новый с нуля (services/admin_actions.py::_resolve_or_promote)."""

    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    telegram_id: Mapped[int | None] = mapped_column(protected("users", "telegram_id"), unique=True, index=True, nullable=True)
    full_name: Mapped[str] = mapped_column(protected("users", "full_name"))
    role: Mapped[str] = mapped_column(String(16))
    # Независимые управленческие полномочия. ``role`` остаётся основной
    # ролью для старых клиентов, а эти признаки позволяют одному человеку
    # одновременно быть федеральным координатором, координатором регионов и
    # техническим superuser без взаимного затирания ролей.
    is_superuser: Mapped[bool] = mapped_column(Boolean, default=False)
    is_federal: Mapped[bool] = mapped_column(Boolean, default=False)
    is_coordinator: Mapped[bool] = mapped_column(Boolean, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    phone: Mapped[str | None] = mapped_column(protected("users", "phone"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    activated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # Режим «войти как» (utils/users.resolve_user, IMPERSONATOR_ROLES) — кого
    # пользователь сейчас видит вместо себя. Осмысленно только у ролей из
    # IMPERSONATOR_ROLES (superuser, federal); у всех остальных всегда NULL.
    # Не рекурсивно: если цель сама окажется с непустым полем, это поле у
    # неё игнорируется — глубина ровно один уровень.
    view_as_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    # Человек из «Состава», за которым стоит этот аккаунт. Инвариант: заполнено
    # у всех ролей, кроме superuser (техническая роль, в составе не значится).
    # Даёт «Личный кабинет» (api/routers/profile.py) — свои же данные состава,
    # редактируемые самим человеком. unique=True — на одного человека максимум
    # один аккаунт (страховка на уровне БД поверх проверки в сервисе).
    member_id: Mapped[int | None] = mapped_column(ForeignKey("members.id"), unique=True, nullable=True)

    led_region: Mapped["Region | None"] = relationship(
        back_populates="leader", foreign_keys="Region.leader_user_id", uselist=False
    )
    coordinated_regions: Mapped[list["CoordinatorRegion"]] = relationship(
        back_populates="coordinator", cascade="all, delete-orphan"
    )
    member: Mapped["Member | None"] = relationship(back_populates="user", foreign_keys=[member_id])


class NotificationPreference(Base):
    """Scheduled Telegram reminders only. A missing row keeps prior behaviour."""

    __tablename__ = "notification_preferences"

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    events: Mapped[bool] = mapped_column(Boolean, default=True, server_default=true())
    tasks: Mapped[bool] = mapped_column(Boolean, default=True, server_default=true())
    birthdays: Mapped[bool] = mapped_column(Boolean, default=True, server_default=true())


class Region(Base):
    __tablename__ = "regions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(128), unique=True)
    # Название в родительном падеже («Красноярска», «Санкт-Петербурга») — для
    # подписи руководителя «Руководитель Академистов {genitive_name}».
    # Программно склонять русские топонимы ненадёжно (пример: «Москва» →
    # «Москвы»), поэтому админ вводит один раз при создании региона
    # (scripts/admin.py region-add --genitive). Пусто — используется name как есть.
    genitive_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # Многоразовый код на вход в форму самостоятельной заявки на вступление
    # (t.me/<bot>?start=APPLY_XXXX) — один на регион, живёт, пока руководитель
    # его не обновит (см. utils/invites.py, services/admin_actions.py).
    application_code: Mapped[str | None] = mapped_column(String(32), unique=True, nullable=True)
    # Руководитель отделения — один на регион (ТЗ §3).
    leader_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    leader: Mapped["User | None"] = relationship(back_populates="led_region", foreign_keys=[leader_user_id])
    members: Mapped[list["Member"]] = relationship(back_populates="region", cascade="all, delete-orphan")
    categories: Mapped[list["Category"]] = relationship(back_populates="region", cascade="all, delete-orphan")
    transactions: Mapped[list["Transaction"]] = relationship(back_populates="region", cascade="all, delete-orphan")
    events: Mapped[list["Event"]] = relationship(back_populates="region", cascade="all, delete-orphan")
    documents: Mapped[list["Document"]] = relationship(back_populates="region", cascade="all, delete-orphan")
    cells: Mapped[list["UniversityCell"]] = relationship(back_populates="region", cascade="all, delete-orphan")


class University(Base):
    """Управляемый каталог вузов региона.

    Руководство добавляет записи вручную: пригодного внешнего API каталога
    нет. Вуз остаётся глобально уникальным по имени, принадлежит одному
    региону и может быть скрыт из выбора без потери связей с участниками.
    """

    __tablename__ = "universities"
    __table_args__ = (Index("uq_universities_name_ci", text("lower(name)"), unique=True),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True)
    # Older writers can omit this column. The upgrade rebuilds their keys.
    name_key: Mapped[str | None] = mapped_column(Text, unique=True, index=True, nullable=True)

    @validates("name")
    def update_name_key(self, _field, name: str) -> str:
        self.name_key = university_key(name)
        return name

    # Регион управляет каталогом. При регистрации место учёбы выбирают глобально.
    region_id: Mapped[int | None] = mapped_column(ForeignKey("regions.id"), nullable=True, index=True)
    # Архивный вуз остаётся у уже привязанных участников, но больше не
    # предлагается при регистрации и редактировании состава.
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class UniversityCell(Base):
    """Вузовская ячейка внутри региона — не отдельная волна, а сужение того же
    региона до одного вуза (см. utils/access.py: ROLE_CELL_LEADER видит только
    свою ячейку, но в границах региона родителя). Количество ячеек на регион
    произвольное, в некоторых регионах их вовсе нет.

    В обычном случае возникает сама: человеку в «Составе» проставили вуз —
    utils/university_cells.resolve_member_cell находит или заводит ячейку
    с этим university_id в его регионе. university_id nullable ради ячеек,
    заведённых вручную до появления каталога (scripts/admin.py cell-add)."""

    __tablename__ = "university_cells"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    formation_status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    university_id: Mapped[int | None] = mapped_column(ForeignKey("universities.id"), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(128))
    # Родительный падеж («СПбГУ» не склоняется, но «Урал» → «Урала» —
    # тот же приём, что и Region.genitive_name).
    genitive_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    leader_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    vk_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Выделено регионом, копейки. Факт считается суммой Transaction.cell_id
    # (utils/balance_calc.get_cell_totals) — ровно как план/факт мероприятия.
    allocated_budget: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    region: Mapped["Region"] = relationship(back_populates="cells")
    university: Mapped["University | None"] = relationship()
    leader: Mapped["User | None"] = relationship(foreign_keys=[leader_user_id])


class CoordinatorRegion(Base):
    """Назначение региона координатору. Один регион — один координатор (ТЗ §3),
    что и закрепляет UNIQUE на region_id."""

    __tablename__ = "coordinator_regions"
    __table_args__ = (UniqueConstraint("region_id", name="uq_coordinator_regions_region"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    coordinator_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"))

    coordinator: Mapped["User"] = relationship(back_populates="coordinated_regions")
    region: Mapped["Region"] = relationship()


class Member(Base):
    """Человек в составе регионального отделения. Не пользователь системы:
    своего telegram_id и входа в кабинет у него в волне 1 нет (ТЗ §18)."""

    __tablename__ = "members"
    __table_args__ = (CheckConstraint("stars >= 0", name="ck_members_stars_nonnegative"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    # None — «региональный» человек, не привязан к конкретному вузу
    # (регионы без ячеек, либо человек не относится ни к одной ячейке).
    cell_id: Mapped[int | None] = mapped_column(ForeignKey("university_cells.id"), nullable=True, index=True)
    full_name: Mapped[str] = mapped_column(protected("members", "full_name"))
    phone: Mapped[str | None] = mapped_column(protected("members", "phone"), nullable=True)
    # Формат "@username" — свободный текст, не связан с User.telegram_id
    # (тот числовой и приходит только через саморегистрацию); ник вводится
    # руками при заполнении/регистрации карточки, для внешней связи.
    telegram_username: Mapped[str | None] = mapped_column(protected("members", "telegram_username"), nullable=True)
    status: Mapped[str] = mapped_column(String(16), default=MEMBER_STATUS_ACTIVIST)
    birth_date: Mapped[date_ | None] = mapped_column(protected("members", "birth_date"), nullable=True)
    # Три вехи членства — не путать с датой создания записи (comment):
    # человека можно завести в системе позже, чем он реально пришёл, и не
    # каждая веха у него уже случилась (активист может не иметь ни
    # посвящения, ни выпуска). Обязательность see api/routers/members.py —
    # руководитель обязан заполнить веху, соответствующую статусу, который
    # он присваивает (посвящение — для «член Братства», выпуск — для
    # «выпускник»); более ранние вехи можно дозаполнить когда угодно.
    activist_joined_at: Mapped[date_ | None] = mapped_column(protected("members", "activist_joined_at"), nullable=True)
    member_inducted_at: Mapped[date_ | None] = mapped_column(protected("members", "member_inducted_at"), nullable=True)
    alumni_graduated_at: Mapped[date_ | None] = mapped_column(protected("members", "alumni_graduated_at"), nullable=True)
    comment: Mapped[str | None] = mapped_column(protected("members", "comment"), nullable=True)
    # Свободный текст заменён на ссылку в каталог (scripts/migrate_university_catalog.py
    # переносит старые значения). None — человек ещё не учится/уже не учится.
    university_id: Mapped[int | None] = mapped_column(ForeignKey("universities.id"), nullable=True, index=True)
    faculty: Mapped[str | None] = mapped_column(protected("members", "faculty"), nullable=True)
    # Текущий курс (1-6); None, если ещё не поступил ИЛИ уже окончил вуз —
    # различает graduated_university ниже. Это чисто академический факт
    # (закончил учиться), не путать со статусом «Выпускник» (member.status —
    # решение руководителя о выходе из студенческого Братства, независимое).
    course: Mapped[int | None] = mapped_column(Integer, nullable=True)
    graduated_university: Mapped[bool] = mapped_column(Boolean, default=False)
    # Бакалавриат/магистратура/аспирантура/ординатура (EDUCATION_LEVEL_LABELS).
    education_level: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Длительность программы в годах. По ТЗ не вводится руками (всегда 4) —
    # поле остаётся ради bump_courses и на случай будущей необходимости.
    study_years: Mapped[int] = mapped_column(Integer, default=4)
    workplace: Mapped[str | None] = mapped_column(protected("members", "workplace"), nullable=True)
    # Учебный год (см. services/education.py), за который курс уже повышен —
    # идемпотентность ежегодного автообновления 1 сентября.
    course_bumped_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    # --- Геймификация: персонаж (план «Персонаж и инвентарь», MVP) ---------
    # Выбранный образ — один из готовых AI-сгенерированных образов
    # (api/routers/character.py::OUTFITS), не собирается из частей.
    # None — образ по умолчанию (первый в каталоге, всегда открыт).
    avatar_outfit: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Свой круглый аватар — путь относительно STORAGE_DIR. Показывается в
    # ленте и комментариях; если не загружен, берётся образ из Академии.
    avatar_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # Свободный рассказ о себе, который человек пишет сам. Показывается всем,
    # кто открыл его профиль, — в отличие от контактов ниже.
    about: Mapped[str | None] = mapped_column(protected("members", "about"), nullable=True)
    # Показывать ли телефон в профиле остальным членам Братства. По умолчанию
    # нет: номер человек сдавал для учёта, а не для показа. Ник в телеграме
    # такого флага не имеет — написать друг другу можно всегда, ради этого
    # профиль и открывают (api/routers/profile.py::public_profile).
    show_phone: Mapped[bool] = mapped_column(Boolean, default=False)
    # Звёздочки — внутриигровая валюта за прогресс по ролям (api/routers/
    # character.py::BRANCHES), копится, тратится в будущем магазине скинов
    # и материальных наград. Не влияет на открытие базовых образов выше —
    # те по-прежнему считаются от общего числа затронутых заданий.
    stars: Mapped[int] = mapped_column(Integer, default=0)

    region: Mapped["Region"] = relationship(back_populates="members")
    university: Mapped["University | None"] = relationship()
    attendance: Mapped[list["EventAttendance"]] = relationship(
        back_populates="member", cascade="all, delete-orphan"
    )
    user: Mapped["User | None"] = relationship(
        back_populates="member", foreign_keys="User.member_id", uselist=False
    )
    quest_progress: Mapped[list["MemberQuestProgress"]] = relationship(
        back_populates="member", cascade="all, delete-orphan"
    )


class Category(Base):
    __tablename__ = "categories"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    name: Mapped[str] = mapped_column(String(64))
    type: Mapped[str] = mapped_column(String(16))  # income / expense
    emoji: Mapped[str | None] = mapped_column(String(8), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    region: Mapped["Region"] = relationship(back_populates="categories")
    keywords: Mapped[list["Keyword"]] = relationship(back_populates="category", cascade="all, delete-orphan")
    transactions: Mapped[list["Transaction"]] = relationship(back_populates="category")


class Keyword(Base):
    """Слово, по которому быстрый ввод («2500 канцелярия») находит категорию."""

    __tablename__ = "keywords"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    category_id: Mapped[int] = mapped_column(ForeignKey("categories.id"))
    word: Mapped[str] = mapped_column(String(64), index=True)  # нормализованное, lowercase

    category: Mapped["Category"] = relationship(back_populates="keywords")


class FinanceTransactionRequest(Base):
    """An immutable creation receipt; deleting a journal row never reopens its key."""

    __tablename__ = "finance_transaction_requests"
    request_ref: Mapped[str] = mapped_column(String(64), primary_key=True)
    signature: Mapped[str] = mapped_column(String(97))


class FinanceTransactionChange(Base):
    """A correction and its author are recorded in the same commit as the journal change."""

    __tablename__ = "finance_transaction_changes"
    __table_args__ = (UniqueConstraint("transaction_id", "revision"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    transaction_id: Mapped[int | None] = mapped_column(ForeignKey("transactions.id", ondelete="SET NULL"), nullable=True)
    actor_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    revision: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    payload: Mapped[str] = mapped_column(protected("finance_transaction_changes", "payload"))


class Transaction(Base):
    """Финансовая операция. Баланс принадлежит региону, а не человеку (ТЗ §7)."""

    __tablename__ = "transactions"
    __table_args__ = (Index("ix_transactions_request_ref", "request_ref", unique=True),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    request_ref: Mapped[str | None] = mapped_column(String(64), ForeignKey("finance_transaction_requests.request_ref"), nullable=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    category_id: Mapped[int | None] = mapped_column(ForeignKey("categories.id"), nullable=True)
    # Необязательная привязка к мероприятию — заменяет копилки бота-донора:
    # план/факт бюджета считается суммой помеченных операций (ТЗ §8).
    event_id: Mapped[int | None] = mapped_column(ForeignKey("events.id"), nullable=True, index=True)
    # Необязательная привязка к вузовской ячейке — план/факт бюджета ячейки
    # считается так же, как у мероприятия (utils/balance_calc.get_cell_totals).
    cell_id: Mapped[int | None] = mapped_column(ForeignKey("university_cells.id"), nullable=True, index=True)
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    amount: Mapped[int] = mapped_column(Integer)  # копейки, всегда > 0
    type: Mapped[str] = mapped_column(String(16))  # income / expense
    date: Mapped[date_] = mapped_column(Date, index=True)
    comment: Mapped[str | None] = mapped_column(protected("transactions", "comment"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    region: Mapped["Region"] = relationship(back_populates="transactions")
    category: Mapped["Category | None"] = relationship(back_populates="transactions")
    event: Mapped["Event | None"] = relationship(back_populates="transactions")
    author: Mapped["User | None"] = relationship()


class EventCreateReceipt(Base):
    """Keep the original request claimed even if its event is removed."""

    __tablename__ = "event_create_receipts"
    request_ref: Mapped[str] = mapped_column(String(64), primary_key=True)
    signature: Mapped[str] = mapped_column(String(97))


class Event(Base):
    __tablename__ = "events"
    __table_args__ = (
        CheckConstraint("total_attendees >= 0 AND total_attendees <= 1000000", name="ck_event_total_attendees"),
        Index("uq_events_recurrence_occurrence", "recurrence_parent_id", "recurrence_occurrence_key", unique=True),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    create_request_ref: Mapped[str | None] = mapped_column(
        ForeignKey("event_create_receipts.request_ref"), unique=True, index=True, nullable=True,
    )
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    # None — мероприятие регионально-городское, не привязано к вузу.
    cell_id: Mapped[int | None] = mapped_column(ForeignKey("university_cells.id"), nullable=True, index=True)
    title: Mapped[str] = mapped_column(protected("events", "title"))
    date: Mapped[date_] = mapped_column(Date, index=True)
    # Необязательное — старые мероприятия и разовые встречи «на весь день»
    # его не имеют; без него напоминание (см. reminder_sent_on ниже) шлётся
    # от полуночи начала дня мероприятия.
    time: Mapped[time_ | None] = mapped_column(Time, nullable=True)
    location: Mapped[str | None] = mapped_column(protected("events", "location"), nullable=True)
    description: Mapped[str | None] = mapped_column(protected("events", "description"), nullable=True)
    # Ответственный — человек из состава региона (Member), а не пользователь системы:
    # в волне 1 организаторы мероприятий кабинета не имеют (ТЗ §18).
    responsible_member_id: Mapped[int | None] = mapped_column(ForeignKey("members.id"), nullable=True)
    status: Mapped[str] = mapped_column(String(16), default=EVENT_STATUS_PLANNED)
    planned_budget: Mapped[int | None] = mapped_column(Integer, nullable=True)  # копейки
    # Unknown is NULL, never inferred from the list of Brotherhood members.
    total_attendees: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Повторяющееся событие: шаблон помечен is_recurring, порождённые записи
    # ссылаются на него через recurrence_parent_id (см. services/recurring_events.py).
    is_recurring: Mapped[bool] = mapped_column(Boolean, default=False)
    recurrence_rule: Mapped[str | None] = mapped_column(String(16), nullable=True)  # weekly / biweekly / monthly
    recurrence_until: Mapped[date_ | None] = mapped_column(Date, nullable=True)
    recurrence_parent_id: Mapped[int | None] = mapped_column(ForeignKey("events.id"), nullable=True)
    # The series slot stays the same when the displayed event date is changed.
    recurrence_occurrence_key: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    # Итог последней успешной рассылки. Проверка повторов ведётся по каждой
    # отметке EventAttendance, поскольку участник может записаться позже.
    reminder_sent_on: Mapped[date_ | None] = mapped_column(Date, nullable=True)

    region: Mapped["Region"] = relationship(back_populates="events")
    responsible: Mapped["Member | None"] = relationship()
    attendance: Mapped[list["EventAttendance"]] = relationship(
        back_populates="event", cascade="all, delete-orphan"
    )
    transactions: Mapped[list["Transaction"]] = relationship(back_populates="event")
    documents: Mapped[list["Document"]] = relationship(back_populates="event")
    tasks: Mapped[list["EventTask"]] = relationship(
        back_populates="event", cascade="all, delete-orphan", order_by="EventTask.position"
    )


class EventTask(Base):
    """Задача цели-мероприятия (раньше «подзадача») — своя обязательная дата
    и статус, несколько исполнителей через EventTaskAssignee (план из
    обсуждения: конференция как цель, «договориться с вузом»/«найти
    лекторов»/... как задачи).

    branch/stars — та же категория, что в «Академии» (api/routers/character.py
    ::BRANCHES), и награда звёздами за выполнение: руководитель выбирает их
    при постановке задачи, исполнитель видит задачу у себя в Академии, в
    Заданиях, в этой категории (api/routers/character.py::_character_payload).
    Начисление — не автоматическое: каждый исполнитель сам нажимает
    «Получить» (EventTaskAssignee.stars_claimed, api/routers/character.py
    ::claim_event_task_stars), как и в каталожных заданиях."""

    __tablename__ = "event_tasks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    event_id: Mapped[int] = mapped_column(ForeignKey("events.id"), index=True)
    title: Mapped[str] = mapped_column(protected("event_tasks", "title"))
    due_date: Mapped[date_] = mapped_column(Date)
    status: Mapped[str] = mapped_column(String(16), default=EVENT_STATUS_PLANNED)
    position: Mapped[int] = mapped_column(Integer, default=0)
    branch: Mapped[str] = mapped_column(String(32), default="organizer")
    # Награда за задачу мероприятия отменена: рядовая работа отмечается
    # сделанной, а не оплачивается (api/routers/event_tasks.py). Колонка
    # оставлена ради истории — в ней лежит то, что было начислено раньше;
    # ничего нового в неё не пишется и наружу она не отдаётся.
    stars: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    event: Mapped["Event"] = relationship(back_populates="tasks")
    assignees: Mapped[list["EventTaskAssignee"]] = relationship(
        back_populates="task", cascade="all, delete-orphan"
    )


class EventTaskAssignee(Base):
    __tablename__ = "event_task_assignees"
    __table_args__ = (UniqueConstraint("task_id", "member_id", name="uq_event_task_assignee"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    task_id: Mapped[int] = mapped_column(ForeignKey("event_tasks.id"), index=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    # Красный кружок-уведомление в Академии — снимается, когда исполнитель
    # открывает свои Задания (api/routers/character.py::get_character).
    is_read: Mapped[bool] = mapped_column(Boolean, default=False)
    section_seen: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    # Звёзды за задачу берутся кнопкой «Получить» — не автоматически при
    # закрытии задачи (api/routers/character.py::claim_event_task_stars).
    stars_claimed: Mapped[bool] = mapped_column(Boolean, default=False)

    task: Mapped["EventTask"] = relationship(back_populates="assignees")
    member: Mapped["Member"] = relationship()


class EventAttendance(Base):
    __tablename__ = "event_attendance"
    __table_args__ = (UniqueConstraint("event_id", "member_id", name="uq_event_attendance"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    event_id: Mapped[int] = mapped_column(ForeignKey("events.id"), index=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    attended: Mapped[bool] = mapped_column(Boolean, default=True)
    # Один подтверждённый ответ Telegram на текущую дату и время события.
    # При переносе события сбрасывается, при наступлении полуночи сохраняется.
    reminder_sent_on: Mapped[date_ | None] = mapped_column(Date, nullable=True)

    event: Mapped["Event"] = relationship(back_populates="attendance")
    member: Mapped["Member"] = relationship(back_populates="attendance")


class DocumentUploadReceipt(Base):
    """Keep the original upload claim even if its document is later removed."""

    __tablename__ = "document_upload_receipts"
    request_ref: Mapped[str] = mapped_column(String(64), primary_key=True)
    signature: Mapped[str] = mapped_column(String(97))


class Document(Base):
    """Файл хранится на диске сервера (STORAGE_DIR), в БД — только метаданные
    и относительный путь. Telegram file_id намеренно не используем (ТЗ §9)."""

    __tablename__ = "documents"
    __table_args__ = (Index("ix_documents_region_created_id", "region_id", "created_at", "id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    upload_request_ref: Mapped[str | None] = mapped_column(
        ForeignKey("document_upload_receipts.request_ref"), unique=True, index=True, nullable=True,
    )
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    event_id: Mapped[int | None] = mapped_column(ForeignKey("events.id"), nullable=True, index=True)
    title: Mapped[str] = mapped_column(protected("documents", "title"))
    stored_path: Mapped[str] = mapped_column(String(512))  # относительно STORAGE_DIR
    original_name: Mapped[str] = mapped_column(protected("documents", "original_name"))
    content_type: Mapped[str | None] = mapped_column(String(128), nullable=True)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0)
    doc_type: Mapped[str | None] = mapped_column(String(32), nullable=True)  # устав / протокол / шаблон / материалы
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    region: Mapped["Region"] = relationship(back_populates="documents")
    event: Mapped["Event | None"] = relationship(back_populates="documents")
    author: Mapped["User | None"] = relationship()


class TaskCreateReceipt(Base):
    """Retain the request claim after a task is removed."""

    __tablename__ = "task_create_receipts"
    request_ref: Mapped[str] = mapped_column(String(64), primary_key=True)
    signature: Mapped[str] = mapped_column(String(97))


class Task(Base):
    __tablename__ = "tasks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    create_request_ref: Mapped[str | None] = mapped_column(
        ForeignKey("task_create_receipts.request_ref"), unique=True, index=True, nullable=True,
    )
    from_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    to_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    title: Mapped[str] = mapped_column(protected("tasks", "title"))
    text: Mapped[str | None] = mapped_column(protected("tasks", "text"), nullable=True)
    deadline: Mapped[date_ | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default=TASK_STATUS_NEW)
    is_read: Mapped[bool] = mapped_column(Boolean, default=False)
    section_seen: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    review_section_seen: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    review_note: Mapped[str | None] = mapped_column(protected("tasks", "review_note"), nullable=True)
    review_is_read: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    # Дата, за которую исполнителю уже отправлено напоминание о приближении
    # дедлайна — чтобы не слать его повторно при каждом цикле нотификатора.
    deadline_notified_on: Mapped[date_ | None] = mapped_column(Date, nullable=True)
    overdue_notified: Mapped[bool] = mapped_column(Boolean, default=False)
    overdue_assignee_notified: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    overdue_author_notified: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())

    author: Mapped["User"] = relationship(foreign_keys=[from_user_id])
    assignee: Mapped["User"] = relationship(foreign_keys=[to_user_id])


# --- Новости -------------------------------------------------------------
# Пришли на смену «Рассылке» (BroadcastMessage/BroadcastRecipient, удалена):
# та адресовалась поимённо руководителям регионов. Новость видят все, кто
# открыл кабинет, — разделения по уровням доступа нет. От чьего имени сказано,
# показывает подпись поста (NewsPost.byline).


class NewsPost(Base):
    """Новость. Видна всем; от чьего имени сказано — говорит byline.

    Подпись сохраняется в момент публикации, а не считается при чтении: автор
    может сменить роль или уйти, но у вышедшего поста атрибуция должна
    остаться прежней (services/news.py::byline_for)."""

    __tablename__ = "news_posts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    author_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    text: Mapped[str] = mapped_column(protected("news_posts", "text"))
    # Articles share the feed, signatures, moderation and media with posts.
    # Publishing a draft creates a new feed ID so read cursors cannot hide it.
    publication_state: Mapped[str] = mapped_column(String(16), default="published", server_default="published", index=True)
    content_kind: Mapped[str] = mapped_column(String(16), default="post", server_default="post")
    article_title: Mapped[str | None] = mapped_column(protected("news_posts", "article_title"), nullable=True)
    article_summary: Mapped[str | None] = mapped_column(protected("news_posts", "article_summary"), nullable=True)
    article_content: Mapped[str | None] = mapped_column(protected("news_posts", "article_content"), nullable=True)
    article_revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    article_source_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    article_source_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    article_updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # «Братство Академистов», «Академисты | Москва» либо имя участника.
    byline: Mapped[str] = mapped_column(protected("news_posts", "byline"), default="")
    # Чем подписан пост: personal — человеком, bratstvo — от всего Братства,
    # otdelenie — от отделения или ячейки. Хранится, а не выводится из текста
    # подписи: по строке это гадание, а от вида зависят и аватар, и то,
    # открывается ли профиль (api/routers/news.py).
    byline_kind: Mapped[str] = mapped_column(String(16), default="personal")
    # Область публикации фиксируется при создании, независимо от будущих ролей автора.
    region_id: Mapped[int | None] = mapped_column(ForeignKey("regions.id"), nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    author: Mapped["User"] = relationship()
    photos: Mapped[list["NewsPhoto"]] = relationship(
        back_populates="post", cascade="all, delete-orphan", order_by="NewsPhoto.sort_order"
    )
    comments: Mapped[list["NewsComment"]] = relationship(
        back_populates="post", cascade="all, delete-orphan"
    )
    reactions: Mapped[list["NewsReaction"]] = relationship(
        back_populates="post", cascade="all, delete-orphan"
    )
    views: Mapped[list["NewsView"]] = relationship(
        back_populates="post", cascade="all, delete-orphan"
    )
    notifications: Mapped[list["NewsNotification"]] = relationship(
        back_populates="post", cascade="all, delete-orphan"
    )

class NewsPhoto(Base):
    """Фотография новости. Как и Document, файл лежит на диске (STORAGE_DIR),
    в БД — метаданные и относительный путь; Telegram file_id не используем."""

    __tablename__ = "news_photos"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("news_posts.id"), index=True)
    stored_path: Mapped[str] = mapped_column(String(512))  # относительно STORAGE_DIR
    original_name: Mapped[str] = mapped_column(protected("news_photos", "original_name"))
    description: Mapped[str | None] = mapped_column(protected("news_photos", "description"), nullable=True)
    content_type: Mapped[str | None] = mapped_column(String(128), nullable=True)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0)
    # Порядок в галерее — тот, в котором автор выбрал файлы.
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    post: Mapped["NewsPost"] = relationship(back_populates="photos")


# Реакция одна — лайк. Набор из нескольких эмодзи пробовали, но в ленте он
# только дробил внимание; кортеж оставлен, чтобы хранилище и проверки не
# переписывать, если реакций снова станет больше.
NEWS_REACTIONS = ("❤️",)


class NewsReaction(Base):
    """Реакция на новость. На человека — одна: повторное нажатие снимает её,
    другая заменяет прежнюю (services/news.py::toggle_reaction)."""

    __tablename__ = "news_reactions"
    __table_args__ = (UniqueConstraint("post_id", "user_id", name="uq_news_reaction_once"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("news_posts.id"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    emoji: Mapped[str] = mapped_column(String(8))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    post: Mapped["NewsPost"] = relationship(back_populates="reactions")


class NewsView(Base):
    """Факт просмотра новости человеком. Считаем уникальных читателей, а не
    открытия, поэтому пара (пост, человек) уникальна."""

    __tablename__ = "news_views"
    __table_args__ = (UniqueConstraint("post_id", "user_id", name="uq_news_view_once"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("news_posts.id"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    post: Mapped["NewsPost"] = relationship(back_populates="views")


class ModerationWord(Base):
    """Слово из перечня проверки текстов (services/moderation.py).

    Лежит в базе, а не в коде: перечень будет меняться по жизни, и каждое
    изменение не должно требовать выкладки.

    Три вида. block — мат, публиковать нельзя. warn — спорное, пост выходит,
    но автор видит вопрос, а руководство получает уведомление. allow —
    исключение: слово, которое начинается так же, как корень из списка, но
    ругательством не является. Без исключений «мудрость» попадала бы под
    «муд», а «мандат» — под «манда».
    """

    __tablename__ = "moderation_words"
    __table_args__ = (UniqueConstraint("root", "kind", name="uq_moderation_word"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Корень в нормализованном виде: без регистра, ё сведена к е.
    root: Mapped[str] = mapped_column(String(64), index=True)
    kind: Mapped[str] = mapped_column(String(8))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class BureauMember(Base):
    """Человек в федеральном бюро и его должность там.

    Бюро — не отделение и не ячейка, а третий уровень: оно кураторствует
    регионы и ведёт то, что к региону не привязано. Поэтому членство в нём
    лежит отдельным измерением поверх состава: человек как числился в своём
    отделении, так и числится, а бюро добавляется к этому, не заменяя.

    Связь с аккаунтом, а не с карточкой в составе, — как у руководителя
    отделения (Region.leader_user_id) и координатора (CoordinatorRegion):
    бюро про то, чем человек управляет, а не где он состоит.

    Должность обязательна: список бюро должен отвечать на вопрос «кто за что»,
    а не только «кто там есть».
    """

    __tablename__ = "bureau_members"
    __table_args__ = (UniqueConstraint("user_id", name="uq_bureau_member_once"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    title: Mapped[str] = mapped_column(String(120))
    # Порядок в списке задаёт руководство: бюро — не алфавитный справочник,
    # первым идёт тот, кто его возглавляет.
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    user: Mapped["User"] = relationship()
    regions: Mapped[list["BureauRegion"]] = relationship(
        back_populates="bureau_member", cascade="all, delete-orphan"
    )


class BureauRegion(Base):
    """Регионы, порученные члену федерального бюро.

    Это отдельный контур от единственного штатного CoordinatorRegion:
    несколько членов бюро могут помогать одному региону, а один человек —
    вести сразу несколько регионов.
    """

    __tablename__ = "bureau_regions"
    __table_args__ = (UniqueConstraint("bureau_member_id", "region_id", name="uq_bureau_region"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    bureau_member_id: Mapped[int] = mapped_column(ForeignKey("bureau_members.id"), index=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)

    bureau_member: Mapped["BureauMember"] = relationship(back_populates="regions")
    region: Mapped["Region"] = relationship()


class NewsNotification(Base):
    """Квитанция об отправленном уведомлении: какое сообщение в какой переписке
    появилось по этому посту.

    Нужна, чтобы уведомление можно было переписать, когда новость удалили.
    Telegram не знает наших постов — чтобы тронуть уже отправленное сообщение,
    ему нужен номер этого сообщения в конкретной переписке. Раньше номер
    выбрасывался сразу после отправки, и удалённая новость продолжала висеть
    в боте как ни в чём не бывало.

    Одна строка на каждого получателя: бот пишет не одно объявление на всех, а
    каждому лично, и сообщения это разные.
    """

    __tablename__ = "news_notifications"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("news_posts.id"), index=True)
    # Переписка с ботом: у личного чата совпадает с telegram_id человека.
    chat_id: Mapped[int] = mapped_column(protected("news_notifications", "chat_id"))
    message_id: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    post: Mapped["NewsPost"] = relationship(back_populates="notifications")


class NewsComment(Base):
    """Комментарий к новости. Пишет любой, кто новость видит; удаляет автор
    комментария, автор новости или федеральный/superuser (services/news.py)."""

    __tablename__ = "news_comments"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("news_posts.id"), index=True)
    author_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    text: Mapped[str] = mapped_column(protected("news_comments", "text"))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    author: Mapped["User"] = relationship()
    post: Mapped["NewsPost"] = relationship(back_populates="comments")


class ReminderDelivery(Base):
    """Short-lived reminder reservations. Confirmed receipts stay on the source."""

    __tablename__ = "reminder_deliveries"
    __table_args__ = (
        CheckConstraint("state IN ('pending','leased','sending','failed','unknown')", name="ck_reminder_delivery_state"),
        Index("ix_reminder_deliveries_state_expiry", "state", "lease_until"),
    )

    # No message, identity, phone, title or recipient address in the queue.
    delivery_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))
    state: Mapped[str] = mapped_column(String(12))
    lease: Mapped[str] = mapped_column(String(32))
    lease_until: Mapped[int] = mapped_column(BigInteger)
    created_at: Mapped[int] = mapped_column(BigInteger)
    last_seen: Mapped[int] = mapped_column(BigInteger, index=True)


class BirthdayNotice(Base):
    """Отметка «поздравление по этому человеку за этот год уже отправлено» —
    чтобы перезапуск бота в течение дня не слал уведомление второй раз."""

    __tablename__ = "birthday_notices"
    __table_args__ = (UniqueConstraint("member_id", "year", name="uq_birthday_notice"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    year: Mapped[int] = mapped_column(Integer)
    sent_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class MembershipApplication(Base):
    """Заявка на вступление — публичная саморегистрация по многоразовой
    ссылке региона (Region.application_code). telegram_id известен сразу
    (заявитель уже написал боту), поэтому при одобрении отдельная
    ссылка-приглашение не нужна — User создаётся сразу активным
    (services/admin_actions.py, handlers/apply.py)."""

    __tablename__ = "membership_applications"
    __table_args__ = (
        Index(
            "uq_membership_applications_pending_telegram",
            "telegram_id",
            unique=True,
            sqlite_where=text("state = 'pending'"),
            postgresql_where=text("state = 'pending'"),
        ),
        Index("uq_membership_applications_pending_external", "external_identity_id", unique=True,
              sqlite_where=text("state = 'pending'"), postgresql_where=text("state = 'pending'")),
        CheckConstraint("telegram_id IS NOT NULL OR external_identity_id IS NOT NULL", name="ck_application_identity"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    region_id: Mapped[int] = mapped_column(ForeignKey("regions.id"), index=True)
    # Ячейка Братства выбирается отдельно от места учёбы: вуз может быть в
    # другом городе или обучение может быть заочным.
    cell_id: Mapped[int | None] = mapped_column(ForeignKey("university_cells.id"), nullable=True, index=True)
    # NULL сохраняется только у старых анкет, в которых выбор не фиксировался.
    cell_choice: Mapped[str | None] = mapped_column(String(8), nullable=True)
    telegram_id: Mapped[int | None] = mapped_column(protected("membership_applications", "telegram_id"), index=True, nullable=True)
    external_identity_id: Mapped[int | None] = mapped_column(ForeignKey("external_identities.id"), nullable=True)
    full_name: Mapped[str] = mapped_column(protected("membership_applications", "full_name"))
    phone: Mapped[str | None] = mapped_column(protected("membership_applications", "phone"), nullable=True)
    telegram_username: Mapped[str | None] = mapped_column(protected("membership_applications", "telegram_username"), nullable=True)
    birth_date: Mapped[date_ | None] = mapped_column(protected("membership_applications", "birth_date"), nullable=True)
    university_id: Mapped[int | None] = mapped_column(ForeignKey("universities.id"), nullable=True)
    faculty: Mapped[str | None] = mapped_column(protected("membership_applications", "faculty"), nullable=True)
    # Только у заявок из собственной формы регистрации Mini App — внешняя
    # форма-отбор на academists.ru курс/уровень/статус не спрашивает
    # (см. api/routers/register.py).
    course: Mapped[int | None] = mapped_column(Integer, nullable=True)
    graduated_university: Mapped[bool] = mapped_column(Boolean, default=False)
    education_level: Mapped[str | None] = mapped_column(String(32), nullable=True)
    workplace: Mapped[str | None] = mapped_column(protected("membership_applications", "workplace"), nullable=True)
    # Статус (активист/член Братства/выпускник) — человек выбирает сам при
    # регистрации (MEMBER_STATUS_LABELS), переносится на Member при одобрении.
    # Не путать с state ниже — то состояние самой заявки (на рассмотрении/
    # одобрена/отклонена), это разные вещи.
    member_status: Mapped[str] = mapped_column(String(16), default=MEMBER_STATUS_ACTIVIST)
    state: Mapped[str] = mapped_column(String(16), default=APPLICATION_STATE_PENDING)
    reviewed_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    reject_reason: Mapped[str | None] = mapped_column(protected("membership_applications", "reject_reason"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    region: Mapped["Region"] = relationship()
    university: Mapped["University | None"] = relationship()
    reviewed_by: Mapped["User | None"] = relationship()


class Quest(Base):
    """Задание геймификации (план «Персонаж и инвентарь», MVP) — общий
    список на все регионы, заполняется вручную (пока без админ-интерфейса,
    правится через scripts/seed_quests.py). «Лесенка» повторов — простая
    CSV-строка порогов («1» — разовое, «1,3,10» — растущая цель на
    повторяемые дела вроде килы; см. thresholds_list ниже)."""

    __tablename__ = "quests"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    title: Mapped[str] = mapped_column(String(128), unique=True)
    description: Mapped[str | None] = mapped_column(String(500), nullable=True)
    emoji: Mapped[str] = mapped_column(String(8))
    thresholds: Mapped[str] = mapped_column(String(64), default="1")
    # Награда за каждую ступень. Пустая строка — награда равна самому порогу
    # (лесенка «1,3,10» платит 1, 3 и 10), так было задумано изначально и так
    # осталось у всех прежних заданий. Но у «расклеить 500 стикеров» порог —
    # это объём работы, а не цена: платить 500 ★ за одну ступень значило бы
    # выдать за неё в семь раз больше, чем за весь остальной каталог. Поэтому
    # цену можно задать отдельно: «25,50,100,250,500» при «1,2,3,5,10».
    rewards: Mapped[str] = mapped_column(String(64), default="")
    position: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    def thresholds_list(self) -> list[int]:
        return [int(x) for x in self.thresholds.split(",") if x.strip()]

    def rewards_list(self) -> list[int]:
        """Цена каждой ступени. Без своей цены ступень стоит столько же,
        сколько её порог, — прежнее поведение для прежних заданий."""
        own = [int(x) for x in (self.rewards or "").split(",") if x.strip()]
        thresholds = self.thresholds_list()
        if not own:
            return thresholds
        # Короче лесенки — недостающие ступени стоят как их порог.
        return own + thresholds[len(own):]


class MemberQuestProgress(Base):
    """Счётчик выполнений одного задания одним человеком — сколько раз
    отмечено руководителем (api/routers/quests.py), не булево «сделано/нет»."""

    __tablename__ = "member_quest_progress"
    __table_args__ = (UniqueConstraint("member_id", "quest_id", name="uq_member_quest"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    quest_id: Mapped[int] = mapped_column(ForeignKey("quests.id"), index=True)
    count: Mapped[int] = mapped_column(Integer, default=0)
    # Сколько звёзд уже забрано человеком по этому заданию (сумма пройденных
    # ступеней лесенки, за которые нажали «Получить») — см.
    # api/routers/character.py::claim_quest_stars. Руководитель, отмечая
    # «+1», прогресс двигает, но звёзды не начисляет — забирает сам человек.
    stars_claimed: Mapped[int] = mapped_column(Integer, default=0)
    # Сохраняет заработанную награду при изменении/архивации каталога.
    earned_stars_floor: Mapped[int] = mapped_column(Integer, default=0)
    # Исполнитель сначала отправляет выполнение на проверку. Счётчик
    # прогресса увеличивается только после решения руководителя.
    pending_count: Mapped[int] = mapped_column(Integer, default=0)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    submitted_note: Mapped[str | None] = mapped_column(protected("member_quest_progress", "submitted_note"), nullable=True)
    assigned_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True, index=True)
    assigned_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    assignment_note: Mapped[str | None] = mapped_column(protected("member_quest_progress", "assignment_note"), nullable=True)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    personal_seen_token: Mapped[str | None] = mapped_column(String(64), nullable=True)

    member: Mapped["Member"] = relationship(back_populates="quest_progress")
    quest: Mapped["Quest"] = relationship()
    assigned_by: Mapped["User | None"] = relationship(foreign_keys=[assigned_by_user_id])


class QuestActivity(Base):
    __tablename__ = "quest_activity"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    quest_id: Mapped[int] = mapped_column(ForeignKey("quests.id"), index=True)
    actor_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    action: Mapped[str] = mapped_column(String(24))
    note: Mapped[str | None] = mapped_column(protected("quest_activity", "note"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class SectionRead(Base):
    __tablename__ = "section_reads"
    __table_args__ = (UniqueConstraint("user_id", "section", "scope_id", name="uq_section_read"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    section: Mapped[str] = mapped_column(String(16))
    scope_id: Mapped[int] = mapped_column(Integer, default=0)
    last_item_id: Mapped[int] = mapped_column(Integer, default=0)


class MentorPreparation(Base):
    """One opt-in preparation dossier per member; personal content is encrypted."""
    __tablename__ = "mentor_preparations"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), unique=True)
    invited_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    payload: Mapped[str] = mapped_column(protected("mentor_preparations", "payload"))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class AcademyBook(Base):
    """Owner-approved shared library. PDF contents use private encrypted storage."""
    __tablename__ = "academy_books"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    key: Mapped[str] = mapped_column(String(80), unique=True)
    title: Mapped[str] = mapped_column(String(255))
    stored_path: Mapped[str] = mapped_column(String(255))
    original_name: Mapped[str] = mapped_column(String(255))
    source_sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    position: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)


class AcademyTerm(Base):
    """Approved editorial text, never generated or inferred from member data."""
    __tablename__ = "academy_terms"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    key: Mapped[str] = mapped_column(String(80), unique=True)
    term: Mapped[str] = mapped_column(String(120))
    definition: Mapped[str] = mapped_column(Text)
    position: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)


class BallParticipant(Base):
    """An account-bound invitation. Personal details stay in encrypted User/Member fields."""
    __tablename__ = "ball_participants"
    __table_args__ = (CheckConstraint("revision > 0", name="ck_ball_participant_revision"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), unique=True)
    invited: Mapped[bool] = mapped_column(Boolean, default=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    updated_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    invited_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class BallCourseProgress(Base):
    """Only catalog identifiers and exercise flags. No names, answers or free text."""
    __tablename__ = "ball_course_progress"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer)
    marks: Mapped[dict] = mapped_column(JSON)


class BallAudit(Base):
    __tablename__ = "ball_audits"
    __table_args__ = (CheckConstraint("action IN ('invited', 'revoked')", name="ck_ball_audit_action"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    actor_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    participant_user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    action: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class ShopPurchase(Base):
    """Покупка в магазине за звёзды (план «Персонаж и инвентарь») — каталог
    товаров захардкожен в api/routers/shop.py::SHOP_ITEMS (id/цена/тип), тут
    только факт покупки. kind='outfit' сразу даёт доступ к образу (см.
    api/routers/character.py); kind='physical' — материальная вещь, которую
    отдают очно, fulfilled выставляет руководитель после выдачи."""

    __tablename__ = "shop_purchases"
    __table_args__ = (UniqueConstraint("member_id", "item_id", name="uq_shop_purchase_member_item"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    member_id: Mapped[int] = mapped_column(ForeignKey("members.id"), index=True)
    item_id: Mapped[str] = mapped_column(String(32))
    kind: Mapped[str] = mapped_column(String(16))
    price_stars: Mapped[int] = mapped_column(Integer)
    fulfilled: Mapped[bool] = mapped_column(Boolean, default=False)
    # Красный кружок у руководителя на вкладке «Состав» — снимается, когда он
    # открывает покупки этого человека (api/routers/shop.py::list_member_purchases).
    seen_by_leader: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    member: Mapped["Member"] = relationship()
