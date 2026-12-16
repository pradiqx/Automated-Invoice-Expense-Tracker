"""Utility endpoints for health check, LAN IP discovery, and mobile upload QR code."""

from __future__ import annotations

import io
import socket

import qrcode
from fastapi import APIRouter, HTTPException, Query, status
from fastapi.responses import StreamingResponse

router = APIRouter(prefix="/api", tags=["utils"])


def detect_lan_ip() -> str:
    """Return the host's primary outbound LAN IPv4 address, falling back to 127.0.0.1."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(0.5)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        return ip or "127.0.0.1"
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def _normalize_scheme(scheme: str) -> str:
    """Validate and normalize URL scheme to http or https."""
    cleaned = (scheme or "http").strip().lower()
    if cleaned not in {"http", "https"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Scheme must be 'http' or 'https'",
        )
    return cleaned


@router.get("/health")
def health_check() -> dict[str, str]:
    """Return service health status and API version."""
    return {"status": "ok", "version": "1.0.0"}


@router.get("/utils/network-info")
def get_network_info(
    port: int = Query(8000, ge=1, le=65535),
    scheme: str = "http",
) -> dict[str, str | int]:
    """Return local LAN IP and base URL for mobile camera upload."""
    normalized_scheme = _normalize_scheme(scheme)
    ip = detect_lan_ip()
    return {
        "ip": ip,
        "port": port,
        "scheme": normalized_scheme,
        "lan_url": f"{normalized_scheme}://{ip}:{port}",
    }


@router.get("/utils/lan-qr")
def get_lan_qr(
    port: int = Query(8000, ge=1, le=65535),
    scheme: str = "http",
) -> StreamingResponse:
    """Stream a PNG QR code encoding the LAN URL for mobile access."""
    normalized_scheme = _normalize_scheme(scheme)
    ip = detect_lan_ip()
    lan_url = f"{normalized_scheme}://{ip}:{port}"

    qr = qrcode.QRCode(box_size=8, border=2)
    qr.add_data(lan_url)
    qr.make(fit=True)
    image = qr.make_image(fill_color="black", back_color="white")

    buf = io.BytesIO()
    image.save(buf, format="PNG")
    buf.seek(0)

    return StreamingResponse(
        buf,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )
