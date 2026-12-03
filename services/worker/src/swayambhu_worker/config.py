from pathlib import Path

from pydantic import Field
from pydantic_settings import SettingsConfigDict
from swayambhu_providers.settings import ProviderSettings


class WorkerSettings(ProviderSettings):
    """Worker settings, read from environment variables, then `.env` in the working directory.

    AI provider settings come from ProviderSettings."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "postgresql://swayambhu@localhost:5432/swayambhu"
    poll_interval_seconds: float = 5.0
    # Where LocalMediaStore keeps uploads. The API must see the same directory.
    media_root: Path = Path("/data/media")
    # A running job whose worker hasn't heartbeated for this long is taken over by another.
    job_lease_seconds: float = 600.0
    # The longest one FFmpeg or FFprobe run may take before it's stopped and the job retried.
    media_timeout_seconds: float = 4 * 3600.0
    # Pieces of one recording sent to the transcription provider at once. 8 is the lowest
    # published provider cap (ElevenLabs Free); verify provider limits before raising it.
    transcription_concurrency: int = Field(default=8, ge=1, le=16)
    # Unfinished uploads untouched this long are deleted. Keep the API's value the same.
    upload_retention_days: int = 3
