---
title: InvoiceIQ
emoji: 🧾
colorFrom: gray
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# InvoiceIQ — Automated Invoice Expense Tracker

Minimalist, offline-first web application that reads invoice images (`JPG`, `PNG`, `WEBP`) and `PDF` files with local OCR (`RapidOCR` + `pdfplumber`), shows extracted fields on an editable confirmation screen before saving, detects duplicate invoices, tracks monthly budgets & spending alerts, and exports `PDF` / `Excel` reports.

## Demo Account
Click **Use Demo Account** on the Sign In screen (`demo@invoicetracker.local` / `Demo@1234`) to explore preloaded sample invoices, receipts, budgets, and alerts.

## Local Run
```bash
python -m pip install -r requirements.txt
python run.py
```
Open `http://localhost:8000` (use `python run.py --ssl` for mobile camera capture over LAN).

## Hugging Face Spaces Notes (Free Tier)
- Runs in Docker on port `7860` (`2 vCPU / 16 GB RAM`).
- Uses built-in **SQLite** by default (storage resets if the Space rebuilds/restarts; **Use Demo Account** re-seeds automatically).
- **Recommended Secret**: Add `JWT_SECRET` (random ≥32-char string) under **Space Settings → Variables and secrets**.
- **Optional Secrets**: Add `GEMINI_API_KEY` or `OPENAI_API_KEY` if you want optional Vision AI OCR enhancement; otherwise free local OCR runs automatically with no API keys required.
