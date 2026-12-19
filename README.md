# vedara-api

Booking API for the Vedara Resort website (`Arshofficial/aangan-estate`). Plain Node 18+ with one dependency (`pg`).

- `GET /api/availability?from=YYYY-MM-DD&to=YYYY-MM-DD` returns booked and held slots, in the shape of the site's `availability.json`.
- `POST /api/requests` validates a request, recomputes the quote from the server rate card, refuses clashes, and holds the date for 48 hours. It returns the reference.
- `POST /api/orders` creates a Razorpay order for the advance on a held request.
- `POST /api/verify` checks the Razorpay signature and confirms the booking.
- `POST /api/webhooks/razorpay` receives `payment.captured`, `order.paid` and `payment.failed`.
- `GET /admin` is the management page. Use it to see requests, confirm or cancel them, and block dates for offline bookings or closures. It needs `ADMIN_TOKEN`.
- `GET /api/config` and `GET /api/health` report whether payments and the database are on.

## Settings (environment variables on Render)

| Name | What |
|---|---|
| `DATABASE_URL` | Postgres connection string. Without it, data is kept in memory and lost on restart. |
| `ADMIN_TOKEN` | A long random secret for `/admin`. Without it, admin is off. |
| `ALLOWED_ORIGINS` | Comma-separated site origins allowed to call the API, e.g. `https://aangan-estate.onrender.com` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | From Razorpay Dashboard → Account & Settings → API keys. Online payment switches on when both are set. |
| `RAZORPAY_WEBHOOK_SECRET` | The secret you choose when adding the webhook `https://<api>/api/webhooks/razorpay` in Razorpay. |
| `SEED_SAMPLE` | `0` stops the sample bookings being loaded into an empty database. |

Never commit secrets. Set them in the Render dashboard.

## Run locally

```
npm install
PORT=8790 node server.js
```
