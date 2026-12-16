"""CLI entrypoint for launching the Automated Invoice Expense Tracker API server."""

from __future__ import annotations

import argparse
import ipaddress
from datetime import datetime, timedelta, timezone
from pathlib import Path

import uvicorn

BASE_DIR = Path(__file__).resolve().parent


def ensure_self_signed_cert(certs_dir: Path) -> tuple[Path, Path]:
    """Return paths to cert.pem and key.pem, generating a self-signed cert if missing."""
    cert_path = certs_dir / "cert.pem"
    key_path = certs_dir / "key.pem"
    if cert_path.exists() and key_path.exists():
        return cert_path, key_path

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    certs_dir.mkdir(parents=True, exist_ok=True)
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Invoice Expense Tracker Local"),
            x509.NameAttribute(NameOID.COMMON_NAME, "localhost"),
        ]
    )
    now = datetime.now(timezone.utc)
    san = x509.SubjectAlternativeName(
        [
            x509.DNSName("localhost"),
            x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
            x509.IPAddress(ipaddress.ip_address("0.0.0.0")),
        ]
    )
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(san, critical=False)
        .sign(private_key, hashes.SHA256())
    )

    key_path.write_bytes(
        private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    return cert_path, key_path


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse CLI flags for host, port, reload, and optional HTTPS."""
    parser = argparse.ArgumentParser(
        description="Run the Automated Invoice & Expense Tracker server."
    )
    parser.add_argument("--host", default="0.0.0.0", help="Bind host address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8000, help="Bind port (default: 8000)")
    parser.add_argument(
        "--reload",
        action="store_true",
        help="Enable Uvicorn auto-reload for development",
    )
    parser.add_argument(
        "--ssl",
        action="store_true",
        help="Serve over HTTPS using a self-signed certificate in certs/",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    """Launch Uvicorn for backend.main:app."""
    args = parse_args(argv)
    uvicorn_kwargs: dict[str, object] = {
        "host": args.host,
        "port": args.port,
        "reload": args.reload,
    }
    if args.ssl:
        cert_path, key_path = ensure_self_signed_cert(BASE_DIR / "certs")
        uvicorn_kwargs["ssl_certfile"] = str(cert_path)
        uvicorn_kwargs["ssl_keyfile"] = str(key_path)

    uvicorn.run("backend.main:app", **uvicorn_kwargs)


if __name__ == "__main__":
    main()
