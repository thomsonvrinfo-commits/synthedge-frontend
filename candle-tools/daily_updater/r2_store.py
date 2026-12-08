"""R2 access over the S3-compatible API (used by the daily job on GitHub Actions)."""
from __future__ import annotations

import os
from typing import List, Optional

from candle_core import BUCKET


class StoreConfigError(Exception):
    pass


class R2Store:
    def __init__(self, account_id: str, access_key_id: str, secret_access_key: str, bucket: str = BUCKET):
        import boto3  # lazy: tests use FakeStore

        self.bucket = bucket
        self.s3 = boto3.client(
            "s3", endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=access_key_id, aws_secret_access_key=secret_access_key, region_name="auto",
        )

    @classmethod
    def from_env(cls) -> "R2Store":
        names = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")
        missing = [n for n in names if not os.environ.get(n)]
        if missing:
            raise StoreConfigError(f"missing environment variable(s): {', '.join(missing)} (set them as GitHub Actions secrets)")
        return cls(*(os.environ[n] for n in names), bucket=os.environ.get("R2_BUCKET", BUCKET))

    def list_keys(self, prefix: str) -> List[str]:
        keys, token = [], None
        while True:
            kw = {"Bucket": self.bucket, "Prefix": prefix}
            if token:
                kw["ContinuationToken"] = token
            r = self.s3.list_objects_v2(**kw)
            keys += [o["Key"] for o in r.get("Contents", [])]
            if not r.get("IsTruncated"):
                return keys
            token = r["NextContinuationToken"]

    def get_bytes(self, key: str) -> Optional[bytes]:
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None

    def exists(self, key: str) -> bool:
        return key in self.list_keys(key)

    def put_bytes(self, key: str, data: bytes) -> None:
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType="application/octet-stream")
