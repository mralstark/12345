"""Private communication uses internal account IDs; no provider identity is stored here."""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from database.base import Base
from database.protected_fields import protected


class MessagingGate(Base):
    """One transactional writer at a time for the initial single-VPS deployment."""

    __tablename__ = "messaging_gate"
    id: Mapped[int] = mapped_column(primary_key=True)


class MessagingConversation(Base):
    __tablename__ = "messaging_conversations"
    id: Mapped[int] = mapped_column(primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))
    unique_key: Mapped[str | None] = mapped_column(String(90), unique=True)
    # No cascade from a physically removed source task or publication.
    context_id: Mapped[int | None]
    title: Mapped[str] = mapped_column(protected(__tablename__, "title"))
    share_history: Mapped[bool] = mapped_column(Boolean, default=False)
    latest_seq: Mapped[int] = mapped_column(default=0)
    cursor: Mapped[int] = mapped_column(default=0)
    last_activity: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    closed: Mapped[bool] = mapped_column(default=False)


class MessagingMembership(Base):
    __tablename__ = "messaging_memberships"
    __table_args__ = (Index("ix_messaging_inbox", "user_id", "state", "archived"),)
    conversation_id: Mapped[int] = mapped_column(
        ForeignKey("messaging_conversations.id"), primary_key=True
    )
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    role: Mapped[str] = mapped_column(String(10), default="member")
    state: Mapped[str] = mapped_column(String(12), default="active")
    since_seq: Mapped[int] = mapped_column(default=1)
    since_event: Mapped[int] = mapped_column(default=0)
    read_cursor: Mapped[int] = mapped_column(default=0)
    delivered_cursor: Mapped[int] = mapped_column(default=0)
    pinned: Mapped[bool] = mapped_column(default=False)
    archived: Mapped[bool] = mapped_column(default=False)
    hidden_until_seq: Mapped[int | None]
    notify_mode: Mapped[str] = mapped_column(String(12), default="all")
    sound: Mapped[bool] = mapped_column(default=False)
    # Legacy clients and rolled-back servers see previews only if both were enabled.
    preview: Mapped[bool] = mapped_column(default=False)
    preview_only: Mapped[str | None] = mapped_column(String(12))
    quiet_from: Mapped[int | None]
    quiet_to: Mapped[int | None]


class MessagingMessage(Base):
    __tablename__ = "messaging_messages"
    __table_args__ = (
        UniqueConstraint("conversation_id", "seq"),
        UniqueConstraint("conversation_id", "author_id", "client_message_id"),
        Index("ix_messaging_date", "conversation_id", "created_at", "seq"),
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(ForeignKey("messaging_conversations.id"))
    seq: Mapped[int]
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    client_message_id: Mapped[str] = mapped_column(String(80))
    body: Mapped[str | None] = mapped_column(protected(__tablename__, "body"))
    request_digest: Mapped[str] = mapped_column(protected(__tablename__, "request_digest"))
    reply_to_id: Mapped[int | None] = mapped_column(ForeignKey("messaging_messages.id"))
    linked_news_id: Mapped[int | None]
    version: Mapped[int] = mapped_column(default=1)
    pinned: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime)
    edited_at: Mapped[datetime | None]
    deleted_at: Mapped[datetime | None]


class MessagingAttachment(Base):
    __tablename__ = "messaging_attachments"
    __table_args__ = (Index("ix_messaging_uploads", "uploader_id", "message_id", "created_at"),)
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    conversation_id: Mapped[int] = mapped_column(
        ForeignKey("messaging_conversations.id"), index=True
    )
    uploader_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    message_id: Mapped[int | None] = mapped_column(ForeignKey("messaging_messages.id"), index=True)
    storage_key: Mapped[str] = mapped_column(String(220), unique=True)
    filename: Mapped[str] = mapped_column(protected(__tablename__, "filename"))
    mime_type: Mapped[str] = mapped_column(String(128))
    size_bytes: Mapped[int]
    kind: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[datetime]


class MessagingReaction(Base):
    __tablename__ = "messaging_reactions"
    message_id: Mapped[int] = mapped_column(ForeignKey("messaging_messages.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    emoji: Mapped[str] = mapped_column(String(16), primary_key=True)


class MessagingMention(Base):
    __tablename__ = "messaging_mentions"
    message_id: Mapped[int] = mapped_column(ForeignKey("messaging_messages.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)


class MessagingOutbox(Base):
    """Durable sync log. No message bodies or names in replay payloads."""

    __tablename__ = "messaging_outbox"
    __table_args__ = (UniqueConstraint("conversation_id", "cursor"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(ForeignKey("messaging_conversations.id"))
    cursor: Mapped[int]
    kind: Mapped[str] = mapped_column(String(32))
    message_id: Mapped[int | None]
    created_at: Mapped[datetime]


class MessagingDelivery(Base):
    __tablename__ = "messaging_notification_deliveries"
    __table_args__ = (
        UniqueConstraint("message_id", "user_id", "channel"),
        Index("ix_messaging_deliveries_due", "state", "available_at"),
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    message_id: Mapped[int] = mapped_column(ForeignKey("messaging_messages.id"))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    channel: Mapped[str] = mapped_column(String(16))
    state: Mapped[str] = mapped_column(String(12), default="pending")
    available_at: Mapped[datetime]
    attempts: Mapped[int] = mapped_column(default=0)
    lease: Mapped[str | None] = mapped_column(String(64))


class MessagingBlock(Base):
    __tablename__ = "messaging_blocks"
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)


class MessagingContactPreference(Base):
    __tablename__ = "messaging_contact_preferences"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    allow_requests: Mapped[bool] = mapped_column(default=True)


class MessagingContactCode(Base):
    """Only a one-use digest is persisted, never the invitation secret."""

    __tablename__ = "messaging_contact_codes"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(index=True)


class MessagingReport(Base):
    __tablename__ = "messaging_reports"
    __table_args__ = (UniqueConstraint("reporter_id", "message_id"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    reporter_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    message_id: Mapped[int] = mapped_column(ForeignKey("messaging_messages.id"))
    reason: Mapped[str] = mapped_column(protected(__tablename__, "reason"))
    excerpt: Mapped[str] = mapped_column(protected(__tablename__, "excerpt"))
    created_at: Mapped[datetime]
    resolved_at: Mapped[datetime | None]
    reviewer_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class MessagingRequestLog(Base):
    __tablename__ = "messaging_request_log"
    __table_args__ = (Index("ix_messaging_limits", "user_id", "category", "created_at"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    category: Mapped[str] = mapped_column(String(12))
    created_at: Mapped[datetime]
