"""Tests for Reference Visuals ingestion, SSRF blocking, and 9:16 normalization."""

from __future__ import annotations

import base64
import io
import sys
from pathlib import Path

from PIL import Image

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


def _make_data_url(width: int, height: int, fmt: str = "PNG") -> str:
    im = Image.new("RGB", (width, height), (30, 120, 200))
    buf = io.BytesIO()
    im.save(buf, format=fmt)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    mime = "image/png" if fmt == "PNG" else "image/jpeg"
    return f"data:{mime};base64,{b64}"


def test_reference_ingestor_blocks_ssrf_and_invalid_protocols() -> None:
    from decision_engine.reference_ingestor import ingest_reference_visual

    for bad_url in (
        "http://127.0.0.1:8080/secret.jpg",
        "http://169.254.169.254/latest/meta-data",
        "ftp://example.com/image.jpg",
        "file:///etc/passwd",
    ):
        res = ingest_reference_visual(
            ref_id="ref_ssrf",
            base_dir=ROOT_DIR,
            source_type="URL",
            source_url=bad_url,
        )
        assert res["processingStatus"] == "NOT_READABLE"
        assert res["validationResult"]["accessible"] is False


def test_reference_ingestor_normalizes_landscape_square_and_rejects_undersized() -> None:
    from decision_engine.reference_ingestor import ingest_reference_visual

    # Landscape 1600x900 -> 1080x1920 blurred backdrop extension
    res_land = ingest_reference_visual(
        ref_id="ref_test_land",
        base_dir=ROOT_DIR,
        source_type="UPLOAD",
        data_url=_make_data_url(1600, 900, "JPEG"),
    )
    assert res_land["processingStatus"] == "READY"
    assert res_land["normalizedDimensions"] == {"width": 1080, "height": 1920}
    assert res_land["normalizationMethod"] == "blurred_backdrop_extend"
    assert len(res_land["contentHash"]) == 64

    # Square 800x800 -> 1080x1920
    res_sq = ingest_reference_visual(
        ref_id="ref_test_sq",
        base_dir=ROOT_DIR,
        source_type="UPLOAD",
        data_url=_make_data_url(800, 800, "PNG"),
    )
    assert res_sq["processingStatus"] == "READY"
    assert res_sq["normalizedDimensions"] == {"width": 1080, "height": 1920}

    # Portrait 900x1600 -> smart portrait crop
    res_port = ingest_reference_visual(
        ref_id="ref_test_port",
        base_dir=ROOT_DIR,
        source_type="UPLOAD",
        data_url=_make_data_url(900, 1600, "JPEG"),
    )
    assert res_port["processingStatus"] == "READY"
    assert res_port["normalizationMethod"] == "smart_portrait_crop"

    # Undersized 120x120 -> REJECTED cleanly
    res_small = ingest_reference_visual(
        ref_id="ref_test_small",
        base_dir=ROOT_DIR,
        source_type="UPLOAD",
        data_url=_make_data_url(120, 120, "PNG"),
    )
    assert res_small["processingStatus"] == "REJECTED"
    assert res_small["validationResult"]["validDimensions"] is False

    # Corrupt base64 -> NOT_READABLE cleanly
    res_bad = ingest_reference_visual(
        ref_id="ref_test_bad",
        base_dir=ROOT_DIR,
        source_type="UPLOAD",
        data_url="data:image/png;base64,bm90X2FuX2ltYWdl",
    )
    assert res_bad["processingStatus"] == "NOT_READABLE"
